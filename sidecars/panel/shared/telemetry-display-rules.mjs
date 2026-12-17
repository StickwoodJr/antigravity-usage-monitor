/**
 * @fileoverview 跨 Backend / Frontend / CLI 共用的纯展示阈值、紧凑格式化、第三方配额分池与精确整数缩放规则。
 */

import {
  normalizePromptCacheAlertEnabled,
  normalizePromptCacheMinContextPct,
  normalizePromptCacheWarnBeforeSec,
  resolvePromptCacheTtlSec,
} from './settings-normalization.mjs';

export const THIRD_PARTY_POOL_RE =
  /3p|claude|anthropic|fable|gpt|openai|oss|sonnet|opus|haiku|third[-_\s]?party/i;

/**
 * 判断模型或配额桶文本是否归属第三方模型池（Claude & GPT / OSS / 3P）。
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isThirdPartyPoolText(text) {
  return THIRD_PARTY_POOL_RE.test(String(text || ''));
}

/**
 * 输出速度四档语义色阶分类（`'muted'|'good'|'info'|'warn'|'danger'`）。
 */
export function classifySpeedTier(tokPerSec) {
  if (tokPerSec == null || !Number.isFinite(Number(tokPerSec)) || Number(tokPerSec) <= 0) {
    return 'muted';
  }
  const v = Number(tokPerSec);
  if (v >= 60) return 'good';
  if (v >= 35) return 'info';
  if (v >= 20) return 'warn';
  return 'danger';
}

/**
 * 缓存命中率四档语义色阶分类（`'muted'|'good'|'info'|'warn'|'danger'`）。
 */
export function classifyCacheTier(cacheHitPct, promptTokens = null) {
  if (cacheHitPct == null || !Number.isFinite(Number(cacheHitPct))) {
    return 'muted';
  }
  const v = Number(cacheHitPct);
  if (promptTokens != null && Number(promptTokens) <= 0 && v <= 0) {
    return 'muted';
  }
  if (v >= 85) return 'good';
  if (v >= 65) return 'info';
  if (v >= 30) return 'warn';
  return 'danger';
}

/**
 * 单步费用告警色阶分类（`''|'warn'|'danger'`）。
 */
export function classifyStepCostTier(costUsd) {
  if (costUsd == null || !Number.isFinite(Number(costUsd))) return '';
  const v = Number(costUsd);
  if (v >= 0.3) return 'danger';
  if (v >= 0.15) return 'warn';
  return '';
}

/**
 * 首字延迟告警色阶分类（`'muted'|''|'warn'|'danger'`）。
 */
export function classifyTtftTier(ttftSec) {
  if (ttftSec == null || !Number.isFinite(Number(ttftSec)) || Number(ttftSec) < 0) {
    return 'muted';
  }
  const v = Number(ttftSec);
  if (v >= 30) return 'danger';
  if (v >= 18) return 'warn';
  return '';
}

export function formatCompactTokens(num) {
  const n = Number(num || 0);
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatCompactCapsuleCost(costUsd) {
  if (costUsd == null || !Number.isFinite(Number(costUsd))) return '--';
  const val = Math.max(0, Number(costUsd));
  if (val === 0) return '$0.00';
  if (val < 0.001) return '<$0.001';
  if (val < 1) return `$${val.toFixed(3)}`;
  if (val < 100) return `$${val.toFixed(2)}`;
  return `$${Math.round(val)}`;
}

export function formatCompactCapsuleTtft(ttftSec) {
  if (ttftSec == null || !Number.isFinite(Number(ttftSec)) || Number(ttftSec) < 0) return '--s';
  const val = Number(ttftSec);
  if (val < 1) return `${val.toFixed(2)}s`;
  if (val < 100) return `${val.toFixed(1)}s`;
  return `${Math.round(val)}s`;
}

function readPool5hRemainingPct(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const raw = pool.remainingPct ?? pool.remaining5hPct;
  return raw != null && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

function readPoolWeeklyRemainingPct(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const raw = pool.weeklyRemainingPct ?? pool.remainingWeeklyPct;
  return raw != null && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

function isArgonPoolObject(pool) {
  if (!pool || typeof pool !== 'object') return false;
  if (pool.poolKey === 'Argon' || pool.family === 'Argon') return true;
  return /\bargon\b/i.test(String(pool.poolKey || pool.poolLabel || pool.family || ''));
}

function isClaudePoolObject(pool) {
  if (!pool || typeof pool !== 'object') return false;
  if (pool.poolKey === 'Claude & GPT' || pool.family === 'Claude & GPT') return true;
  return isThirdPartyPoolText(pool.poolKey || pool.poolLabel || pool.family || '');
}

function hasPoolQuotaNumbers(pool) {
  if (!pool || typeof pool !== 'object' || pool.isAvailable === false) return false;
  return readPool5hRemainingPct(pool) != null || readPoolWeeklyRemainingPct(pool) != null;
}

export function hasAnyAvailableQuotaPool(quotas) {
  if (!quotas || typeof quotas !== 'object') return false;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  if (pools.some(hasPoolQuotaNumbers)) return true;
  if (hasPoolQuotaNumbers(quotas.activePool)) return true;
  if (readPool5hRemainingPct(quotas.weekly) != null) return true;
  return false;
}

export function hasClaudeQuotaPool(quotas) {
  if (!quotas || typeof quotas !== 'object') return false;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  if (pools.some((p) => isClaudePoolObject(p) && hasPoolQuotaNumbers(p))) {
    return true;
  }
  if (isClaudePoolObject(quotas.activePool) && hasPoolQuotaNumbers(quotas.activePool)) {
    return true;
  }
  return false;
}

/**
 * 判断当前配额摘要中是否存在独立的 Argon 周限配额池（如 Google AI Pro 账号）。
 *
 * @param {object|null|undefined} quotas
 * @returns {boolean}
 */
export function hasArgonWeeklyQuotaPool(quotas) {
  if (!quotas || typeof quotas !== 'object') return false;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  const argonPool = pools.find(isArgonPoolObject);
  if (argonPool && readPoolWeeklyRemainingPct(argonPool) != null) {
    return true;
  }
  const activePool = quotas.activePool;
  if (activePool && isArgonPoolObject(activePool) && readPoolWeeklyRemainingPct(activePool) != null) {
    return true;
  }
  return false;
}

/**
 * 解析胶囊指定配额槽位（`quota_auto` / `gemini_5h` / `gemini_weekly` / `argon_weekly` / `claude_5h` / `claude_weekly`）的整数剩余百分比。
 *
 * @param {object|null|undefined} quotas
 * @param {string} slotKey
 * @returns {number|null}
 */
export function resolveCapsuleQuotaSlotPct(quotas, slotKey) {
  if (!quotas || typeof quotas !== 'object') return null;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  const activePool = quotas.activePool || null;
  const weekly = quotas.weekly || null;

  if (slotKey === 'quota_auto') {
    const candidates = [];
    if (activePool && Number.isFinite(Number(activePool.remainingPct))) {
      candidates.push(Number(activePool.remainingPct));
    }
    const activeWk = readPoolWeeklyRemainingPct(activePool);
    if (activeWk != null) {
      candidates.push(activeWk);
    }
    if (!candidates.length && weekly && Number.isFinite(Number(weekly.remainingPct))) {
      candidates.push(Number(weekly.remainingPct));
    }
    if (!candidates.length && pools.length > 0) {
      for (const p of pools) {
        if (p && Number.isFinite(Number(p.remainingPct))) candidates.push(Number(p.remainingPct));
        const pWk = readPoolWeeklyRemainingPct(p);
        if (pWk != null) candidates.push(pWk);
      }
    }
    if (!candidates.length) return null;
    return Math.max(0, Math.min(100, Math.round(Math.min(...candidates))));
  }

  if (slotKey === 'argon_weekly') {
    const argonPool = pools.find(isArgonPoolObject);
    let argonPct = readPoolWeeklyRemainingPct(argonPool);
    if (argonPct == null && isArgonPoolObject(activePool)) {
      argonPct = readPoolWeeklyRemainingPct(activePool);
    }
    if (argonPct == null || !Number.isFinite(argonPct)) return null;
    return Math.max(0, Math.min(100, Math.round(argonPct)));
  }

  const isClaude = slotKey.startsWith('claude_');
  const isWeekly = slotKey.endsWith('_weekly');
  let rawPct = null;

  if (isClaude) {
    const claudePool =
      pools.find((p) => p?.poolKey === 'Claude & GPT') ||
      pools.find((p) => isThirdPartyPoolText(p?.poolKey || p?.poolLabel || ''));
    const cand = isWeekly ? readPoolWeeklyRemainingPct(claudePool) : claudePool?.remainingPct;
    if (cand != null && Number.isFinite(Number(cand))) {
      rawPct = Number(cand);
    } else if (activePool && isThirdPartyPoolText(activePool.family || activePool.poolLabel || '')) {
      const fb = isWeekly ? readPoolWeeklyRemainingPct(activePool) : activePool.remainingPct;
      if (fb != null && Number.isFinite(Number(fb))) rawPct = Number(fb);
    }
  } else {
    const stdGemini =
      pools.find((p) => p?.poolKey === 'Gemini') ||
      pools.find(
        (p) =>
          /gemini/i.test(String(p?.poolKey || p?.poolLabel || '')) &&
          !/carbon|argon/i.test(String(p?.poolKey || ''))
      );
    const geminiFamilyPools = pools.filter((p) =>
      /gemini|carbon|argon/i.test(String(p?.poolKey || p?.poolLabel || ''))
    );
    const primaryCand = isWeekly ? readPoolWeeklyRemainingPct(stdGemini) : stdGemini?.remainingPct;
    if (primaryCand != null && Number.isFinite(Number(primaryCand))) {
      rawPct = Number(primaryCand);
    } else {
      const familyVals = geminiFamilyPools
        .map((p) => (isWeekly ? readPoolWeeklyRemainingPct(p) : p?.remainingPct))
        .filter((v) => v != null && Number.isFinite(Number(v)))
        .map(Number);
      if (familyVals.length > 0) {
        rawPct = Math.min(...familyVals);
      } else if (
        activePool &&
        !isThirdPartyPoolText(activePool.family || activePool.poolLabel || '')
      ) {
        const fb = isWeekly ? readPoolWeeklyRemainingPct(activePool) : activePool.remainingPct;
        if (fb != null && Number.isFinite(Number(fb))) rawPct = Number(fb);
      }
      if (
        rawPct == null &&
        isWeekly &&
        weekly &&
        !isThirdPartyPoolText(weekly.poolFamily || '') &&
        weekly.remainingPct != null &&
        Number.isFinite(Number(weekly.remainingPct))
      ) {
        rawPct = Number(weekly.remainingPct);
      }
    }
  }

  if (rawPct == null || !Number.isFinite(rawPct)) return null;
  return Math.max(0, Math.min(100, Math.round(rawPct)));
}

/**
 * 使用最大余数法（Hamilton 方法）将各非零分桶等比缩放至目标整数总和，
 * 保证 0 值通道绝不被凭空分配余数，且缩放后各分桶之和精确等于 `targetTotal`。
 *
 * @param {Record<string, number>} buckets
 * @param {readonly string[]} keys
 * @param {number} targetTotal
 * @returns {Record<string, number>}
 */
export function scaleBucketsExact(buckets, keys, targetTotal) {
  const safeTarget = Math.max(0, Math.round(Number(targetTotal || 0)));
  const out = {};
  let currentSum = 0;
  for (const k of keys) {
    const val = Math.max(0, Number(buckets[k] || 0));
    out[k] = val;
    currentSum += val;
  }
  if (safeTarget === 0 || currentSum <= 0) {
    for (const k of keys) out[k] = 0;
    return out;
  }
  if (currentSum === safeTarget) {
    for (const k of keys) out[k] = Math.round(out[k]);
    return out;
  }
  const remainders = [];
  let assigned = 0;
  for (const k of keys) {
    const rawVal = out[k];
    if (rawVal <= 0) {
      out[k] = 0;
      continue;
    }
    const exact = (rawVal * safeTarget) / currentSum;
    const floored = Math.floor(exact);
    out[k] = floored;
    assigned += floored;
    remainders.push({ key: k, rem: exact - floored, orig: rawVal });
  }
  const diff = safeTarget - assigned;
  if (diff > 0 && remainders.length > 0) {
    remainders.sort((a, b) => b.rem - a.rem || b.orig - a.orig);
    for (let i = 0; i < diff; i++) {
      out[remainders[i % remainders.length].key] += 1;
    }
  }
  return out;
}

export function formatPromptCacheCountdown(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) {
    return remSec > 0 ? `${mins}m${String(remSec).padStart(2, '0')}s` : `${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hrs}h${String(remMin).padStart(2, '0')}m` : `${hrs}h`;
}

export function formatPromptCacheContextSummary(contextPct, contextTokens = 0) {
  const pctNum = Number(contextPct);
  const tokNum = Math.max(0, Number(contextTokens || 0));
  const hasPct = Number.isFinite(pctNum) && pctNum > 0;
  const pctStr = hasPct ? `${Math.round(pctNum)}%` : '';
  const tokStr = tokNum > 0 ? formatCompactTokens(tokNum) : '';
  if (pctStr && tokStr) return `${pctStr} (${tokStr})`;
  return pctStr || tokStr || '0%';
}

export function evaluatePromptCacheStatus(promptCache, settings = null, nowMs = Date.now()) {
  const enabled = normalizePromptCacheAlertEnabled(settings?.promptCacheAlertEnabled);
  const minContextPct = normalizePromptCacheMinContextPct(settings?.promptCacheMinContextPct);
  const configuredWarnSec = normalizePromptCacheWarnBeforeSec(settings?.promptCacheWarnBeforeSec);
  const contextTokens = Math.max(0, Number(promptCache?.contextTokens || 0));
  const contextLimitTokens = Math.max(0, Number(promptCache?.contextLimitTokens || 0));
  const rawPct = Number(promptCache?.contextPct);
  const contextPct =
    Number.isFinite(rawPct) && rawPct > 0
      ? Math.round(rawPct * 10) / 10
      : contextLimitTokens > 0 && contextTokens > 0
        ? Math.round((contextTokens / contextLimitTokens) * 1000) / 10
        : 0;
  const base = {
    enabled,
    state: 'disabled',
    toneClass: '',
    tier: 'muted',
    ttlSec: 0,
    ttlSource: 'disabled',
    warnBeforeSec: configuredWarnSec,
    minContextPct,
    elapsedSec: 0,
    remainingSec: 0,
    shouldAlert: false,
    cycleKey: '',
    lastTouchMs: 0,
    cascadeId: String(promptCache?.cascadeId || ''),
    title: String(promptCache?.title || ''),
    hasRunningSubagents: Boolean(promptCache?.hasRunningSubagents),
    waitingApproval: Boolean(promptCache?.waitingApproval),
    contextTokens,
    contextPct,
    modelLabel: String(promptCache?.modelLabel || ''),
    modelFamily: String(promptCache?.modelFamily || 'Other'),
    modelGroupId: String(promptCache?.modelGroupId || ''),
  };

  if (!enabled) return base;
  if (!promptCache || typeof promptCache !== 'object') {
    return { ...base, state: 'idle_empty' };
  }

  const lastTouchMs = Number(promptCache.lastTouchMs || 0);
  const resolvedTtl = resolvePromptCacheTtlSec(promptCache, settings);
  const ttlSec = resolvedTtl.ttlSec;
  const effectiveWarnSec = ttlSec > 0 ? Math.min(configuredWarnSec, Math.max(15, ttlSec - 10)) : configuredWarnSec;
  const common = {
    ...base,
    ttlSec,
    ttlSource: resolvedTtl.source,
    warnBeforeSec: effectiveWarnSec,
    lastTouchMs: lastTouchMs > 0 ? Math.floor(lastTouchMs) : 0,
    modelFamily: resolvedTtl.family,
    cycleKey:
      promptCache.cascadeId && lastTouchMs > 0
        ? `${String(promptCache.cascadeId).toLowerCase()}:${Math.floor(lastTouchMs)}`
        : '',
  };

  if (ttlSec <= 0) {
    return { ...common, state: 'model_disabled' };
  }
  if (promptCache.isMainRunning === true) {
    return { ...common, state: 'running', toneClass: 'tone-info', tier: 'info' };
  }
  if (!(lastTouchMs > 0)) {
    return { ...common, state: 'idle_empty' };
  }
  if (promptCache.lastStepIsCompaction === true) {
    return { ...common, state: 'compacted' };
  }
  if (minContextPct > 0 && common.contextPct < minContextPct) {
    return { ...common, state: 'below_threshold' };
  }

  const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const elapsedSec = Math.max(0, Math.floor((safeNow - lastTouchMs) / 1000));
  const remainingSec = ttlSec - elapsedSec;

  if (remainingSec <= 0) {
    return {
      ...common,
      state: 'expired',
      toneClass: 'tone-danger',
      tier: 'danger',
      elapsedSec,
      remainingSec: 0,
      shouldAlert: false,
    };
  }

  if (remainingSec <= effectiveWarnSec) {
    return {
      ...common,
      state: 'expiring',
      toneClass: 'tone-warn',
      tier: 'warn',
      elapsedSec,
      remainingSec,
      shouldAlert: !common.hasRunningSubagents && !common.waitingApproval,
    };
  }

  return {
    ...common,
    state: 'warm',
    toneClass: 'tone-good',
    tier: 'good',
    elapsedSec,
    remainingSec,
    shouldAlert: false,
  };
}

export const CONTEXT_ANCHOR_CHANNEL_KEYS = [
  'systemTools',
  'mcpTools',
  'skills',
  'systemPrompt',
  'userRules',
  'checkpoint',
];

export const CONTEXT_DYNAMIC_CHANNEL_KEYS = [
  'userInput',
  'assistant',
  'toolResults',
  'subagent',
];

const ALL_CONTEXT_CHANNEL_KEYS = [
  ...CONTEXT_DYNAMIC_CHANNEL_KEYS,
  ...CONTEXT_ANCHOR_CHANNEL_KEYS,
];

/**
 * Determines whether API-reported prompt tokens (`inputTokens + cacheReadTokens`) represent a complete
 * request-level context accounting — allowing legitimate `< 0.5` ratios caused by multi-image estimation
 * inflation or stripped historical thinking while still rejecting partial gateways missing cacheReadTokens.
 */
export function isReliableApiContextPrompt({
  promptTokens,
  cacheReadTokens = 0,
  rawBreakdownTotal,
  nonEvictableRawTotal = 0,
  prevPromptTokens = 0,
}) {
  const prompt = Math.max(0, Number(promptTokens || 0));
  const rawTotal = Math.max(0, Number(rawBreakdownTotal || 0));
  if (prompt <= 0 || rawTotal <= 0) return false;
  if (prompt >= rawTotal * 0.5) return true;

  const cache = Math.max(0, Number(cacheReadTokens || 0));
  const nonEvictRaw = Math.max(0, Number(nonEvictableRawTotal || 0));
  const prevPrompt = Math.max(0, Number(prevPromptTokens || 0));

  if (prompt < 1500 || prompt < rawTotal * 0.08) return false;
  if (nonEvictRaw > 0 && prompt < nonEvictRaw * 0.45) return false;

  if (cache > 0) return true;

  if (prevPrompt > 0 && prompt < prevPrompt * 0.5) return false;
  const uncachedMinRatio = nonEvictRaw > 0 ? 0.12 : 0.2;
  return prompt >= rawTotal * uncachedMinRatio;
}

/**
 * Aligns 10-channel local pre-request estimates to the API-reported prompt token total.
 * When `overallScale < 0.65` (e.g. multi-image or large tool-output overestimation), preserves
 * non-evictable static channels at the observed text tokenization ratio (default 0.72) and squeezes
 * estimation bloat out of the dynamic history channels.
 */
export function alignContextChannelsToPrompt(channels, targetPromptTokens, options = {}) {
  const safeTarget = Math.max(0, Math.round(Number(targetPromptTokens || 0)));
  let anchorRaw = 0;
  let dynamicRaw = 0;
  for (const k of CONTEXT_ANCHOR_CHANNEL_KEYS) {
    anchorRaw += Math.max(0, Number(channels?.[k] || 0));
  }
  for (const k of CONTEXT_DYNAMIC_CHANNEL_KEYS) {
    dynamicRaw += Math.max(0, Number(channels?.[k] || 0));
  }
  const rawTotal = anchorRaw + dynamicRaw;
  if (safeTarget === 0 || rawTotal <= 0) {
    return scaleBucketsExact(channels || {}, ALL_CONTEXT_CHANNEL_KEYS, 0);
  }

  const overallScale = safeTarget / rawTotal;
  if (overallScale >= 0.65 || anchorRaw <= 0 || dynamicRaw <= 0) {
    return scaleBucketsExact(channels, ALL_CONTEXT_CHANNEL_KEYS, safeTarget);
  }

  const prefScale = Number(options?.preferredStaticScale || 0);
  const staticScale =
    Number.isFinite(prefScale) && prefScale >= 0.55 && prefScale <= 1.05
      ? prefScale
      : 0.72;
  const desiredAnchor = Math.round(anchorRaw * staticScale);
  const maxAnchorShare = dynamicRaw >= anchorRaw ? 0.85 : 0.92;
  const cappedAnchor = Math.min(desiredAnchor, Math.round(safeTarget * maxAnchorShare));
  const minProportionalAnchor = Math.round(anchorRaw * overallScale);
  const anchorTarget = Math.max(minProportionalAnchor, Math.min(safeTarget, cappedAnchor));

  if (anchorTarget <= 0 || anchorTarget >= safeTarget) {
    return scaleBucketsExact(channels, ALL_CONTEXT_CHANNEL_KEYS, safeTarget);
  }

  const alignedAnchors = scaleBucketsExact(channels, CONTEXT_ANCHOR_CHANNEL_KEYS, anchorTarget);
  const alignedDynamic = scaleBucketsExact(
    channels,
    CONTEXT_DYNAMIC_CHANNEL_KEYS,
    safeTarget - anchorTarget
  );
  return {
    ...alignedDynamic,
    ...alignedAnchors,
  };
}
