/**
 * @fileoverview 官方配额桶归一化、周期窗口识别与多模型池（Gemini / Argon / Carbon / Claude & GPT）构建。
 *
 * 处理所有已知的 Antigravity 服务端配额形态：
 * - Google AI Ultra：Argon / Carbon 与 Flash 共享同一个 Gemini Models 配额池；
 * - Google AI Pro（形态 1）：`RetrieveUserQuotaSummary` 返回独立的 `Gemini 4 Argon` / `Gemini 4 Carbon` 组；
 * - Google AI Pro（形态 2）：`Gemini Models` 组内嵌套独立的 `argon-weekly` / `carbon-weekly` 桶；
 * - Google AI Pro（形态 3）：`GetUserStatus` 的 `clientModelConfigs.quotaInfo` 为 Argon / Carbon 报告了与标准 Gemini 不同的独立剩余比例；
 * - Proto3 零值省略兼容：当配额耗尽（`remainingFraction === 0`）导致字段被省略且存在尚未过期的有效 `resetTime` 时，正确识别为 0% 剩余（100% 已用）。
 */

import { parseIsoMs } from '../trajectory-metrics.mjs';
import { THIRD_PARTY_POOL_RE } from '../shared/telemetry-display-rules.mjs';
import {
  isArgonModelIdentifier,
  isCarbonModelIdentifier,
  resolveModelInfo,
} from './model-pricing.mjs';

/**
 * 将原始配额对象（来自 `RetrieveUserQuotaSummary` 桶或 `clientModelConfigs.quotaInfo`）归一化为百分比结构。
 *
 * @param {object} rawObj
 * @param {number} [nowMs=Date.now()]
 * @returns {{
 *   remainingFraction: number,
 *   remainingPct: number,
 *   remainingIntPct: number,
 *   usedPct: number,
 *   resetTime: string|null,
 *   description: string
 * } | null}
 */
function isInformationalQuotaObj(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return false;
  return Boolean(
    rawObj.informationalOnly === true ||
      rawObj.informational_only === true ||
      rawObj.isInformational === true ||
      String(rawObj.mode || '').toUpperCase() === 'INFORMATIONAL'
  );
}

function normalizeQuotaFraction(rawObj, nowMs = Date.now()) {
  if (!rawObj || typeof rawObj !== 'object') return null;
  const isInformational = isInformationalQuotaObj(rawObj);
  const rawRemAmt = rawObj.remainingAmount ?? rawObj.remaining_amount;
  const rawTotalAmt =
    rawObj.totalAmount ??
    rawObj.total_amount ??
    rawObj.maxAmount ??
    rawObj.max_amount ??
    rawObj.limit;
  const hasRemAmt = rawRemAmt !== undefined && rawRemAmt !== null && Number.isFinite(Number(rawRemAmt));
  const hasTotalAmt =
    rawTotalAmt !== undefined && rawTotalAmt !== null && Number.isFinite(Number(rawTotalAmt)) && Number(rawTotalAmt) > 0;
  let remFrac = null;
  if (rawObj.disabled === true) {
    remFrac = 0;
  } else if (
    rawObj.remainingFraction !== undefined &&
    rawObj.remainingFraction !== null &&
    Number.isFinite(Number(rawObj.remainingFraction))
  ) {
    remFrac = Math.max(0, Math.min(1, Number(rawObj.remainingFraction)));
  } else if (hasRemAmt && hasTotalAmt) {
    remFrac = Math.max(0, Math.min(1, Number(rawRemAmt) / Number(rawTotalAmt)));
  } else if (!isInformational && typeof rawObj.resetTime === 'string' && rawObj.resetTime.trim().length > 0) {
    // Proto3 在配额完全耗尽（0.0）时会省略默认数值字段；仅当 resetTime 是未来有效时间戳且非纯信息桶时才判定为 0% 剩余
    const resetMs = parseIsoMs(rawObj.resetTime);
    if (resetMs > nowMs) {
      remFrac = 0;
    }
  }
  if (remFrac === null) return null;
  const usedFrac = Math.max(0, Math.min(1, 1 - remFrac));
  return {
    remainingFraction: remFrac,
    remainingPct: +(remFrac * 100).toFixed(1),
    remainingIntPct: Math.floor(remFrac * 100 + 1e-6),
    usedPct: +(usedFrac * 100).toFixed(1),
    resetTime: rawObj.resetTime || null,
    description: rawObj.description || '',
    ...(isInformational ? { isInformational: true } : {}),
    ...(hasRemAmt && hasTotalAmt
      ? {
          isCounted: true,
          remainingAmount: Math.max(0, Number(rawRemAmt)),
          totalAmount: Number(rawTotalAmt),
        }
      : {}),
  };
}

/**
 * 识别官方配额桶所属的时间窗口类型（`'5h'` 或 `'weekly'`）。
 *
 * @param {object} bucket
 * @param {number} [_groupBucketCount=1] 所属分组内的桶总数（保留参数签名兼容）
 * @param {number} [nowMs=Date.now()] 当前毫秒时间戳
 * @returns {'5h'|'weekly'}
 */
function classifyOfficialBucketWindow(bucket, _groupBucketCount = 1, nowMs = Date.now()) {
  const w = String(bucket?.window || '')
    .trim()
    .toLowerCase();
  const idAndName = `${bucket?.bucketId || ''} ${bucket?.displayName || ''}`.toLowerCase();
  if (
    w === '5h' ||
    /(?:^|[-_\s])5h(?:$|[-_\s])|five[-_\s]?hour/.test(w) ||
    /(?:^|[-_\s])5h(?:$|[-_\s])|five[-_\s]?hour/.test(idAndName)
  ) {
    return '5h';
  }
  if (w === 'weekly' || w === '7d' || /week/.test(w) || /week/.test(idAndName)) {
    return 'weekly';
  }
  const resetMs = parseIsoMs(bucket?.resetTime);
  if (resetMs > 0 && resetMs <= nowMs + 6 * 3600 * 1000) {
    return '5h';
  }
  return 'weekly';
}

/**
 * 根据分组名称、分组描述及桶 ID 识别配额池归属身份（`Gemini` / `Argon` / `Carbon` / `Claude & GPT`）。
 * 优先识别显式的第三方模型池标识，防止分组描述附带 `"separate from Gemini"` 时把第三方池误吞入 Gemini。
 *
 * @param {{ groupName?: string, groupDesc?: string, bucketId?: string, bucketName?: string }} params
 * @returns {{ poolKey: string, poolLabel: string, poolName: string }}
 */
function classifyQuotaPoolIdentity({
  groupName = '',
  groupDesc = '',
  bucketId = '',
  bucketName = '',
}) {
  const bId = String(bucketId || '');
  const bName = String(bucketName || '');
  const gName = String(groupName || '');
  const gDesc = String(groupDesc || '');
  const primaryText = `${bId} ${bName} ${gName}`;

  if (
    /carbon/i.test(bId) ||
    /carbon/i.test(bName) ||
    /carbon/i.test(gName) ||
    (/\bcarbon\b/i.test(gDesc) &&
      !/\bflash\b/i.test(gDesc) &&
      !/^gemini models$/i.test(gName.trim()))
  ) {
    return {
      poolKey: 'Carbon',
      poolLabel: 'Gemini 4 Carbon',
      poolName: 'Gemini 4 Carbon Pool',
    };
  }
  if (
    /argon/i.test(bId) ||
    /argon/i.test(bName) ||
    /argon/i.test(gName) ||
    (/\bargon\b/i.test(gDesc) &&
      !/\bflash\b/i.test(gDesc) &&
      !/^gemini models$/i.test(gName.trim()))
  ) {
    return {
      poolKey: 'Argon',
      poolLabel: 'Gemini 4 Argon',
      poolName: 'Gemini 4 Argon Pool',
    };
  }
  if (
    THIRD_PARTY_POOL_RE.test(primaryText) ||
    (!/gemini/i.test(primaryText) && THIRD_PARTY_POOL_RE.test(gDesc))
  ) {
    return {
      poolKey: 'Claude & GPT',
      poolLabel: 'Claude & GPT',
      poolName: 'Claude & GPT Pool',
    };
  }
  if (/gemini/i.test(`${primaryText} ${gDesc}`)) {
    return {
      poolKey: 'Gemini',
      poolLabel: 'Gemini',
      poolName: 'Gemini Pool',
    };
  }
  const cleanLabel = (gName || bId || 'Other').trim();
  return {
    poolKey: cleanLabel,
    poolLabel: cleanLabel,
    poolName: `${cleanLabel} Pool`,
  };
}

/**
 * 判断两个归一化配额快照是否代表同一个共享配额桶（剩余比例误差 <= 1.5% 且重置时间相差 <= 2 分钟）。
 *
 * @param {ReturnType<typeof normalizeQuotaFraction>} a
 * @param {ReturnType<typeof normalizeQuotaFraction>} b
 * @returns {boolean}
 */
function quotaFractionsMatch(a, b) {
  if (!a || !b) return false;
  if (Math.abs(a.remainingFraction - b.remainingFraction) > 0.015) return false;
  if (a.resetTime && b.resetTime) {
    const diffMs = Math.abs(parseIsoMs(a.resetTime) - parseIsoMs(b.resetTime));
    if (diffMs > 120_000) return false;
  }
  return true;
}

/**
 * 综合 `RetrieveUserQuotaSummary` 与 `GetUserStatus.clientModelConfigs`，构建动态模型映射表、
 * 分模型配额列表及聚合配额池映射表 (`quotaPoolsMap`)。
 *
 * @param {object|null} officialQuota 来自 `RetrieveUserQuotaSummary` 的响应体
 * @param {object[]} clientConfigs 来自 `GetUserStatus` 的客户端模型配置数组
 * @returns {{
 *   dynamicModelMap: Map<string, object>,
 *   quotaPoolsMap: Map<string, object>,
 *   modelQuotas: object[]
 * }}
 */
export function buildOfficialQuotaPools(officialQuota, clientConfigs = []) {
  const dynamicModelMap = new Map();
  const nowForQuotaMs = Date.now();
  const poolBuilders = new Map();

  function ensurePoolBuilder({ poolKey, poolLabel, poolName }) {
    if (!poolBuilders.has(poolKey)) {
      poolBuilders.set(poolKey, {
        poolKey,
        poolLabel,
        poolName,
        seenInOfficialSummary: false,
        bucket5h: null,
        bucketWeekly: null,
        fallback5h: null,
        models: [],
      });
    }
    return poolBuilders.get(poolKey);
  }

  const rawGroups = Array.isArray(officialQuota?.groups) ? [...officialQuota.groups] : [];
  if (
    Array.isArray(officialQuota?.buckets) &&
    officialQuota.buckets.length > 0 &&
    rawGroups.length === 0
  ) {
    rawGroups.push({ displayName: '', description: '', buckets: officialQuota.buckets });
  }

  for (const grp of rawGroups) {
    const grpBuckets = Array.isArray(grp?.buckets) ? grp.buckets : [];
    for (const b of grpBuckets) {
      const norm = normalizeQuotaFraction(b, nowForQuotaMs);
      if (!norm && isInformationalQuotaObj(b)) continue;
      const ident = classifyQuotaPoolIdentity({
        groupName: grp?.displayName,
        groupDesc: grp?.description,
        bucketId: b?.bucketId,
        bucketName: b?.displayName,
      });
      const builder = ensurePoolBuilder(ident);
      builder.seenInOfficialSummary = true;
      if (!norm) continue;
      const win = classifyOfficialBucketWindow(b, grpBuckets.length, nowForQuotaMs);
      const entry = {
        ...norm,
        bucketId: b?.bucketId || '',
        groupName: grp?.displayName || ident.poolLabel,
        window: win,
      };
      if (win === '5h') {
        if (!builder.bucket5h) {
          builder.bucket5h = entry;
        } else if (!builder.bucketWeekly) {
          // 当同池两个无显式标签桶都处于 <6h 临近重置期时，按重置时间早晚区分 5h 与周限桶
          const prevResetMs = parseIsoMs(builder.bucket5h.resetTime);
          const nextResetMs = parseIsoMs(entry.resetTime);
          if (prevResetMs > 0 && nextResetMs > 0 && nextResetMs < prevResetMs) {
            builder.bucketWeekly = { ...builder.bucket5h, window: 'weekly' };
            builder.bucket5h = entry;
          } else {
            builder.bucketWeekly = { ...entry, window: 'weekly' };
          }
        }
      } else if (!builder.bucketWeekly) {
        builder.bucketWeekly = entry;
      }
    }
  }

  // 注册动态模型字典（不把占位符 rawKey 污染进 modelId），并采样 Carbon / Argon 与标准 Gemini 的单模型 quotaInfo
  let sampleCarbonCfgQuota = null;
  let sampleArgonCfgQuota = null;
  let sampleStdGeminiCfgQuota = null;

  for (const cfg of clientConfigs) {
    const rawKey = cfg?.modelOrAlias?.model;
    if (rawKey) {
      dynamicModelMap.set(rawKey, {
        modelId: cfg.modelId || '',
        label: cfg.label || cfg.modelId || rawKey,
        quotaInfo: cfg.quotaInfo || null,
      });
    }
    const info = resolveModelInfo(rawKey, dynamicModelMap);
    const cfgQuota = normalizeQuotaFraction(cfg?.quotaInfo, nowForQuotaMs);
    if (!cfgQuota || info.family !== 'Gemini') continue;
    if (isCarbonModelIdentifier(rawKey, cfg?.modelId, cfg?.label, info.modelId)) {
      if (!sampleCarbonCfgQuota) sampleCarbonCfgQuota = cfgQuota;
    } else if (isArgonModelIdentifier(rawKey, cfg?.modelId, cfg?.label, info.modelId)) {
      if (!sampleArgonCfgQuota) sampleArgonCfgQuota = cfgQuota;
    } else if (!sampleStdGeminiCfgQuota) {
      sampleStdGeminiCfgQuota = cfgQuota;
    }
  }

  // Pro 账号回退检测：若 RetrieveUserQuotaSummary 未单独列出 Argon / Carbon 分组，
  // 但 GetUserStatus 中 Argon / Carbon 模型的 quotaInfo 与标准 Gemini 明显分离，则合成独立周限池
  if (!poolBuilders.has('Argon') && sampleArgonCfgQuota) {
    const geminiBuilder = poolBuilders.get('Gemini');
    const hasGeminiBaseline = Boolean(
      sampleStdGeminiCfgQuota || geminiBuilder?.bucket5h || geminiBuilder?.bucketWeekly
    );
    const matchesSharedGemini =
      quotaFractionsMatch(sampleArgonCfgQuota, sampleStdGeminiCfgQuota) ||
      quotaFractionsMatch(sampleArgonCfgQuota, geminiBuilder?.bucket5h) ||
      quotaFractionsMatch(sampleArgonCfgQuota, geminiBuilder?.bucketWeekly);

    if (hasGeminiBaseline && !matchesSharedGemini) {
      const argonBuilder = ensurePoolBuilder({
        poolKey: 'Argon',
        poolLabel: 'Gemini 4 Argon',
        poolName: 'Gemini 4 Argon Pool',
      });
      argonBuilder.bucketWeekly = {
        ...sampleArgonCfgQuota,
        bucketId: 'argon-weekly-inferred',
        groupName: 'Gemini 4 Argon',
        window: 'weekly',
      };
    }
  }

  if (!poolBuilders.has('Carbon') && sampleCarbonCfgQuota) {
    const geminiBuilder = poolBuilders.get('Gemini');
    const argonBuilder = poolBuilders.get('Argon');
    const hasBaseline = Boolean(
      sampleStdGeminiCfgQuota ||
        sampleArgonCfgQuota ||
        geminiBuilder?.bucket5h ||
        geminiBuilder?.bucketWeekly ||
        argonBuilder?.bucketWeekly
    );
    const matchesSharedPool =
      quotaFractionsMatch(sampleCarbonCfgQuota, sampleStdGeminiCfgQuota) ||
      quotaFractionsMatch(sampleCarbonCfgQuota, sampleArgonCfgQuota) ||
      quotaFractionsMatch(sampleCarbonCfgQuota, geminiBuilder?.bucket5h) ||
      quotaFractionsMatch(sampleCarbonCfgQuota, geminiBuilder?.bucketWeekly) ||
      quotaFractionsMatch(sampleCarbonCfgQuota, argonBuilder?.bucketWeekly);

    if (hasBaseline && !matchesSharedPool) {
      const carbonBuilder = ensurePoolBuilder({
        poolKey: 'Carbon',
        poolLabel: 'Gemini 4 Carbon',
        poolName: 'Gemini 4 Carbon Pool',
      });
      carbonBuilder.bucketWeekly = {
        ...sampleCarbonCfgQuota,
        bucketId: 'carbon-weekly-inferred',
        groupName: 'Gemini 4 Carbon',
        window: 'weekly',
      };
    }
  }

  const hasDedicatedArgonPool = poolBuilders.has('Argon');
  const hasDedicatedCarbonPool = poolBuilders.has('Carbon');
  const modelQuotas = [];

  for (const cfg of clientConfigs) {
    const rawKey = cfg?.modelOrAlias?.model;
    const info = resolveModelInfo(rawKey, dynamicModelMap);
    const isCarbon = isCarbonModelIdentifier(rawKey, cfg?.modelId, cfg?.label, info.modelId);
    const isArgon = isArgonModelIdentifier(rawKey, cfg?.modelId, cfg?.label, info.modelId);
    const isGemini = info.family === 'Gemini';
    const targetIdent =
      isCarbon && hasDedicatedCarbonPool
        ? { poolKey: 'Carbon', poolLabel: 'Gemini 4 Carbon', poolName: 'Gemini 4 Carbon Pool' }
        : isArgon && hasDedicatedArgonPool
          ? { poolKey: 'Argon', poolLabel: 'Gemini 4 Argon', poolName: 'Gemini 4 Argon Pool' }
          : isGemini
            ? { poolKey: 'Gemini', poolLabel: 'Gemini', poolName: 'Gemini Pool' }
            : { poolKey: 'Claude & GPT', poolLabel: 'Claude & GPT', poolName: 'Claude & GPT Pool' };

    const builder = ensurePoolBuilder(targetIdent);
    if (cfg?.label && !builder.models.includes(cfg.label)) {
      builder.models.push(cfg.label);
    }

    const isModelDisabled = cfg?.disabled === true || cfg?.isDisabled === true;
    const cfgQuota = isModelDisabled ? null : normalizeQuotaFraction(cfg?.quotaInfo, nowForQuotaMs);
    if (!builder.bucket5h && !builder.bucketWeekly && !builder.fallback5h && cfgQuota) {
      if (targetIdent.poolKey === 'Argon' || targetIdent.poolKey === 'Carbon') {
        builder.bucketWeekly = cfgQuota;
      } else {
        builder.fallback5h = cfgQuota;
      }
    }

    const eff5h = builder.bucket5h || (!builder.bucketWeekly ? cfgQuota : null);
    const effWk = builder.bucketWeekly;
    const hasValid5h = Boolean(eff5h);
    modelQuotas.push({
      label: cfg.label,
      modelId: cfg.modelId || info.modelId,
      rawKey,
      family: targetIdent.poolKey,
      isAvailable: !isModelDisabled && Boolean(eff5h || effWk || cfgQuota),
      remainingPct: hasValid5h ? eff5h.remainingPct : null,
      remainingIntPct: hasValid5h ? eff5h.remainingIntPct : null,
      usedPct: hasValid5h ? eff5h.usedPct : null,
      resetTime: hasValid5h ? eff5h.resetTime : null,
      weeklyRemainingPct: effWk?.remainingPct ?? null,
      weeklyRemainingIntPct: effWk?.remainingIntPct ?? null,
      weeklyUsedPct: effWk?.usedPct ?? null,
      weeklyResetTime: effWk?.resetTime || null,
    });
  }

  // 确保基础的 Gemini 与 Claude & GPT 模型池始终存在
  ensurePoolBuilder({ poolKey: 'Gemini', poolLabel: 'Gemini', poolName: 'Gemini Pool' });
  ensurePoolBuilder({
    poolKey: 'Claude & GPT',
    poolLabel: 'Claude & GPT',
    poolName: 'Claude & GPT Pool',
  });

  const quotaPoolsMap = new Map();
  for (const [poolKey, builder] of poolBuilders.entries()) {
    const b5h = builder.bucket5h || builder.fallback5h || null;
    const bWk = builder.bucketWeekly || null;
    const forecast5h = b5h ? computeQuotaForecast(b5h, '5h', nowForQuotaMs) : null;
    const forecastWeekly = bWk ? computeQuotaForecast(bWk, 'weekly', nowForQuotaMs) : null;
    const pace = computeGroupQuotaPaceFromForecasts([forecast5h, forecastWeekly]);
    const isInformational = Boolean(
      (b5h?.isInformational || (!b5h && bWk?.isInformational)) &&
        (!b5h || b5h.isInformational) &&
        (!bWk || bWk.isInformational)
    );
    const countedSource = b5h?.isCounted ? b5h : bWk?.isCounted ? bWk : null;
    const poolObj = {
      poolKey,
      poolLabel: builder.poolLabel,
      poolName: builder.poolName,
      family: poolKey,
      isAvailable: Boolean(b5h || bWk),
      has5h: Boolean(b5h),
      hasWeekly: Boolean(bWk),
      ...(isInformational ? { isInformational: true } : {}),
      ...(countedSource
        ? {
            isCounted: true,
            remainingAmount: countedSource.remainingAmount,
            totalAmount: countedSource.totalAmount,
          }
        : {}),
      remainingFraction: b5h?.remainingFraction ?? null,
      remainingPct: b5h?.remainingPct ?? null,
      remainingIntPct: b5h?.remainingIntPct ?? null,
      usedPct: b5h?.usedPct ?? null,
      resetTime: b5h?.resetTime || null,
      weeklyRemainingFraction: bWk?.remainingFraction ?? null,
      weeklyRemainingPct: bWk?.remainingPct ?? null,
      weeklyRemainingIntPct: bWk?.remainingIntPct ?? null,
      weeklyUsedPct: bWk?.usedPct ?? null,
      weeklyResetTime: bWk?.resetTime || null,
      forecast5h,
      forecastWeekly,
      pace,
      models: builder.models,
    };
    if (builder.seenInOfficialSummary) {
      Object.defineProperty(poolObj, '_seenInOfficialSummary', {
        value: true,
        enumerable: false,
        configurable: true,
      });
    }
    quotaPoolsMap.set(poolKey, poolObj);
  }

  return {
    dynamicModelMap,
    quotaPoolsMap,
    modelQuotas,
  };
}

/**
 * Selects quota pools to display/track: hides unentitled empty fallback pools
 * (e.g. `Claude & GPT` on Gemini-only plans) whenever at least one pool has usable
 * quota or appeared in the official quota summary, while keeping full-outage fallbacks.
 *
 * @param {Map<string, object> | object[]} quotaPoolsMap
 * @returns {object[]}
 */
export function selectVisibleQuotaPools(quotaPoolsMap) {
  const allPools =
    quotaPoolsMap instanceof Map
      ? Array.from(quotaPoolsMap.values())
      : Array.isArray(quotaPoolsMap)
        ? quotaPoolsMap
        : [];
  const activePools = allPools.filter((pool) =>
    Boolean(pool?.isAvailable || pool?._seenInOfficialSummary)
  );
  return activePools.length > 0 ? activePools : allPools;
}

/**
 * Ported & adapted from Obsidian Prism (`usage-core.js` `quotaForecast` & `groupQuotaPace`)
 * by @RMvdesi (GPL-3.0-only). Modified on 2026-11-26 for antigravity-usage-monitor.
 *
 * Computes linear depletion forecast for a `5h` or `weekly` quota bucket.
 *
 * @param {object|null|undefined} bucket
 * @param {'5h'|'weekly'} windowKey
 * @param {number} [nowMs=Date.now()]
 * @returns {{
 *   window: '5h'|'weekly',
 *   remaining: number,
 *   endRemaining: number,
 *   forecastDrop: number,
 *   willExhaust: boolean,
 *   exhaustInMs: number|null,
 *   paceRatio: number,
 *   status: 'idle'|'ok'|'tight'|'exhaust',
 *   resetAtMs: number|null,
 *   resetInMs: number
 * }|null}
 */
export function computeQuotaForecast(bucket, windowKey = '5h', nowMs = Date.now()) {
  if (!bucket || typeof bucket !== 'object' || bucket.disabled === true) return null;
  const rawRem = bucket.remainingFraction ?? bucket.remaining;
  const remNum = Number(rawRem);
  if (!Number.isFinite(remNum)) return null;
  const rem = Math.max(0, Math.min(1, remNum));
  const spanMs = windowKey === 'weekly' ? 7 * 86400 * 1000 : 5 * 3600 * 1000;
  const rawReset = bucket.resetAtMs ?? bucket.resetTime ?? bucket.resetAt;
  const resetMs =
    typeof rawReset === 'number' && Number.isFinite(rawReset)
      ? rawReset > 1e11
        ? rawReset
        : rawReset * 1000
      : parseIsoMs(rawReset);

  const mkFc = (
    endRemaining,
    forecastDrop,
    willExhaust,
    exhaustInMs,
    paceRatio,
    status,
    resetAtMs,
    resetInMs
  ) => ({
    window: windowKey === 'weekly' ? 'weekly' : '5h',
    remaining: rem,
    endRemaining,
    forecastDrop,
    willExhaust,
    exhaustInMs,
    paceRatio,
    status,
    resetAtMs,
    resetInMs,
  });

  if (!(resetMs > 0) || resetMs <= nowMs) {
    return mkFc(rem, 0, false, null, 0, rem < 1 ? 'ok' : 'idle', resetMs > 0 ? resetMs : null, 0);
  }

  const leftMs = Math.max(0, Math.min(spanMs, resetMs - nowMs));
  const elapsedMs = Math.max(0, spanMs - leftMs);
  const used = Math.max(0, 1 - rem);
  const minSmoothMs = windowKey === 'weekly' ? 2 * 3600 * 1000 : 15 * 60 * 1000;

  if (used < 0.005 || elapsedMs < 3 * 60 * 1000) {
    return mkFc(
      rem,
      0,
      rem <= 0.005,
      rem <= 0.005 ? 0 : null,
      0,
      rem <= 0.005 ? 'exhaust' : 'idle',
      resetMs,
      leftMs
    );
  }

  const burnPerMs = used / Math.max(elapsedMs, minSmoothMs);
  const endRemaining = Math.max(0, Math.min(rem, rem - burnPerMs * leftMs));
  const idealUsed = spanMs > 0 ? elapsedMs / spanMs : 0;
  const paceRatio = idealUsed > 0.02 ? used / idealUsed : used / 0.02;
  const timeToZeroMs = burnPerMs > 0 ? rem / burnPerMs : Infinity;
  const willExhaust = rem <= 0.01 || (timeToZeroMs < leftMs * 0.95 && used >= 0.06);
  const status = willExhaust
    ? 'exhaust'
    : paceRatio > 1.18 && used >= 0.05
      ? 'tight'
      : used < 0.01
        ? 'idle'
        : 'ok';

  return mkFc(
    +endRemaining.toFixed(4),
    +Math.max(0, rem - endRemaining).toFixed(4),
    willExhaust,
    Number.isFinite(timeToZeroMs) && willExhaust ? Math.max(0, Math.round(timeToZeroMs)) : null,
    Number(paceRatio.toFixed(2)),
    status,
    resetMs,
    leftMs
  );
}

/**
 * Selects the tightest linear forecast status across a pool's 5h and weekly windows.
 *
 * @param {Array<ReturnType<typeof computeQuotaForecast>>} forecasts
 * @returns {{ status: 'idle'|'ok'|'tight'|'exhaust', primary: object|null }}
 */
export function computeGroupQuotaPaceFromForecasts(forecasts) {
  const rank = { exhaust: 3, tight: 2, ok: 1, idle: 0 };
  let primary = null;
  for (const f of Array.isArray(forecasts) ? forecasts : []) {
    if (!f) continue;
    if (!primary || (rank[f.status] ?? 0) > (rank[primary.status] ?? 0)) {
      primary = f;
    }
  }
  return {
    status: primary ? primary.status : 'idle',
    primary,
  };
}
