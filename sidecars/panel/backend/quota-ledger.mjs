/**
 * @fileoverview 持久化 5h 配额实测增量账本（`quota-ledger.mjs`）与步骤级区间对账引擎。
 *
 * 职责：
 * 1. 接收 `quota-reservation.mjs` 剔除租约预占与双副本抖动后的干净配额结算增量（优先 5h，周限仅记录无 5h 池）；
 * 2. 以有界环形缓冲（默认 5,000 条 / 60 天）节流原子落盘至 `DATA_DIR/quota-efficiency-ledger.json`；
 * 3. 提供 `reconcileStepsWithLedger()` 纯函数，将历史与实时步骤按池与时间区间精确对账到实测 `Δ5hUsedPct`，
 *    覆盖区间之外的步骤平滑回退至「模型×思考档位 5h 校准率 → 模型 5h 校准率 → 池 5h 校准率 → 周限校准率 → API $ 估算」。
 */

import {
  QUOTA_EFFICIENCY_LEDGER_FILE,
  loadJson,
  lsRuntimeEndpoint,
  saveJson,
  saveJsonAsync,
} from './config.mjs';

export const QUOTA_LEDGER_SCHEMA_VERSION = 1;
export const QUOTA_LEDGER_MAX_ENTRIES = 5000;
export const QUOTA_LEDGER_MAX_AGE_MS = 60 * 24 * 3600 * 1000;
export const QUOTA_LEDGER_PERSIST_INTERVAL_MS = 5000;
export const QUOTA_LEDGER_MAX_INTERVAL_SPAN_MS = 30 * 60 * 1000;

function sanitizeCostMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    const cleanKey = String(k || '').trim();
    const num = Number(v);
    if (cleanKey && Number.isFinite(num) && num > 0) {
      out[cleanKey] = +num.toFixed(6);
    }
  }
  return out;
}

function sanitizeStringList(raw, maxLen = 16) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (let i = 0; i < raw.length && out.length < maxLen; i += 1) {
    const s = String(raw[i] || '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function sanitizeLedgerEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ts = Math.floor(Number(raw.ts) || 0);
  const pool = String(raw.pool || '').trim();
  const win = raw.win === 'weekly' ? 'weekly' : '5h';
  const netDeltaPct = Number(raw.netDeltaPct ?? raw.netDelta5hPct);
  const deltaCostUsd = Math.max(0, Number(raw.deltaCostUsd) || 0);
  if (ts <= 0 || !pool || !Number.isFinite(netDeltaPct)) return null;
  if (Math.abs(netDeltaPct) < 1e-5 && deltaCostUsd < 1e-5) return null;
  const prevTs = Math.floor(Number(raw.prevTs) || 0);
  const rawEffRate =
    raw.effRatePctPerUsd ??
    raw.effRate5hPctPerUsd ??
    (deltaCostUsd > 1e-5 && netDeltaPct > 0 ? netDeltaPct / deltaCostUsd : null);
  const effRate =
    rawEffRate !== null && rawEffRate !== undefined && Number.isFinite(Number(rawEffRate)) && Number(rawEffRate) > 0
      ? +Number(rawEffRate).toFixed(4)
      : null;
  const event = String(raw.event || 'normal').trim() || 'normal';
  return {
    ts,
    ...(prevTs > 0 && prevTs < ts ? { prevTs } : {}),
    endpointId: String(raw.endpointId || 'local').trim() || 'local',
    accountScope: String(raw.accountScope || '').trim().toLowerCase(),
    pool,
    win,
    event,
    netDeltaPct: +netDeltaPct.toFixed(4),
    netDelta5hPct: win === '5h' ? +netDeltaPct.toFixed(4) : null,
    deltaCostUsd: +deltaCostUsd.toFixed(6),
    effRatePctPerUsd: effRate,
    effRate5hPctPerUsd: win === '5h' ? effRate : null,
    variantCostsUsd: sanitizeCostMap(raw.variantCostsUsd),
    modes: sanitizeStringList(raw.modes, 8),
    cascadeIds: sanitizeStringList(raw.cascadeIds, 16),
  };
}

/**
 * 创建独立的配额账本实例（支持自定义持久化钩子与单元测试隔离）。
 *
 * @param {{
 *   loadState?: (() => object | null) | null,
 *   saveState?: ((payload: object) => void) | null,
 *   maxEntries?: number,
 *   maxAgeMs?: number,
 *   persistIntervalMs?: number,
 * }} [options]
 */
export function createQuotaLedger({
  loadState = null,
  saveState = null,
  maxEntries = QUOTA_LEDGER_MAX_ENTRIES,
  maxAgeMs = QUOTA_LEDGER_MAX_AGE_MS,
  persistIntervalMs = QUOTA_LEDGER_PERSIST_INTERVAL_MS,
} = {}) {
  let entries = [];
  let hydrated = typeof loadState !== 'function';
  let lastPersistMs = 0;

  function prune(nowMs) {
    const cutoff = nowMs - maxAgeMs;
    if (entries.length > 0 && entries[0].ts < cutoff) {
      entries = entries.filter((e) => e.ts >= cutoff);
    }
    if (entries.length > maxEntries) {
      entries = entries.slice(-maxEntries);
    }
  }

  function ensureHydrated() {
    if (hydrated) return;
    hydrated = true;
    try {
      const persisted = loadState?.();
      if (!persisted || typeof persisted !== 'object') return;
      const rawList = Array.isArray(persisted.entries) ? persisted.entries : [];
      const clean = [];
      for (let i = 0; i < rawList.length; i += 1) {
        const item = sanitizeLedgerEntry(rawList[i]);
        if (item) clean.push(item);
      }
      clean.sort((a, b) => a.ts - b.ts);
      entries = clean;
      prune(Date.now());
    } catch {
      entries = [];
    }
  }

  function persist(nowMs, force = false) {
    if (typeof saveState !== 'function') return;
    if (!force && lastPersistMs > 0 && nowMs - lastPersistMs < persistIntervalMs) {
      return;
    }
    lastPersistMs = nowMs;
    try {
      saveState({
        version: QUOTA_LEDGER_SCHEMA_VERSION,
        savedAt: new Date(nowMs).toISOString(),
        entries,
      });
    } catch {
      // 落盘失败不影响主链路
    }
  }

  function recordDelta(rawEntry, { forcePersist = false } = {}) {
    ensureHydrated();
    const clean = sanitizeLedgerEntry(rawEntry);
    if (!clean) return null;
    entries.push(clean);
    prune(clean.ts);
    persist(clean.ts, forcePersist);
    return clean;
  }

  function getEntries({
    endpointId = null,
    accountScope = null,
    pool = null,
    win = null,
    startMs = 0,
    endMs = Infinity,
  } = {}) {
    ensureHydrated();
    const normEndpoint = endpointId ? String(endpointId).trim() : null;
    const normScope =
      accountScope !== null && accountScope !== undefined
        ? String(accountScope).trim().toLowerCase()
        : null;
    const out = [];
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i];
      if (e.ts < startMs || e.ts > endMs) continue;
      if (normEndpoint && e.endpointId !== normEndpoint) continue;
      if (normScope !== null && normScope !== '' && e.accountScope && e.accountScope !== normScope) {
        continue;
      }
      if (pool && e.pool !== pool) continue;
      if (win && e.win !== win) continue;
      out.push(e);
    }
    return out;
  }

  function reset() {
    entries = [];
    lastPersistMs = 0;
    hydrated = true;
  }

  return {
    recordDelta,
    getEntries,
    reset,
    flush: (nowMs = Date.now()) => persist(nowMs, true),
    size: () => {
      ensureHydrated();
      return entries.length;
    },
  };
}

/**
 * 将步骤列表与持久化的 5h（及周限专属池）实测配额账本进行区间对账，
 * 未被实测账本覆盖的步骤按回退校准费率换算，保证每一步都有明确口径（`quotaBasis`）。
 *
 * 期望输入步骤至少包含：
 * `{ createdAtMs, poolKey, costUsd, cascadeId?, modelBaseLabel?, thinkingLevel? }`
 *
 * `fallbackRateLookup(step)` 返回：
 * `{ ratePctPerUsd: number|null, win: '5h'|'weekly'|'usd', basis: string, isWeeklyOnly?: boolean }`
 *
 * @param {Array<object>} steps
 * @param {Array<object>} ledgerEntries
 * @param {(step: object) => { ratePctPerUsd: number|null, win: string, basis: string, isWeeklyOnly?: boolean }} fallbackRateLookup
 * @returns {Array<{ quotaPct: number, quotaWin: '5h'|'weekly'|'usd', quotaBasis: '5h_observed'|'5h_calibrated'|'weekly_observed'|'weekly_calibrated'|'api_usd_est', isWeeklyOnlyPool: boolean }>}
 */
export function reconcileStepsWithLedger(steps, ledgerEntries, fallbackRateLookup) {
  const n = Array.isArray(steps) ? steps.length : 0;
  if (n === 0) return [];

  // 1. 先按校准回退费率为每步计算先验配额权重（用于区间内比例分摊与未覆盖步骤的最终兜底）
  const results = new Array(n);
  const priorWeights = new Float64Array(n);

  for (let i = 0; i < n; i += 1) {
    const st = steps[i];
    const cost = Math.max(0, Number(st?.costUsd) || 0);
    const fb = typeof fallbackRateLookup === 'function' ? fallbackRateLookup(st) : null;
    const rate =
      fb && Number.isFinite(fb.ratePctPerUsd) && fb.ratePctPerUsd > 0 ? fb.ratePctPerUsd : null;
    const isWeeklyOnlyPool = Boolean(fb?.isWeeklyOnly);
    let quotaPct = 0;
    let quotaWin = 'usd';
    let quotaBasis = 'api_usd_est';

    if (rate !== null) {
      quotaPct = cost * rate;
      quotaWin = fb?.win === 'weekly' ? 'weekly' : '5h';
      quotaBasis = quotaWin === 'weekly' ? 'weekly_calibrated' : '5h_calibrated';
    } else {
      // 完全未校准时，用 API $ 等效权重（1 USD ≈ 1.0 相对配额单位，仅作兜底并显式标注 api_usd_est）
      quotaPct = cost;
      quotaWin = 'usd';
      quotaBasis = 'api_usd_est';
    }
    priorWeights[i] = quotaPct > 0 ? quotaPct : Math.max(cost, 1e-6);
    results[i] = {
      quotaPct,
      quotaWin,
      quotaBasis,
      isWeeklyOnlyPool,
    };
  }

  if (!Array.isArray(ledgerEntries) || ledgerEntries.length === 0) {
    return results;
  }

  // 2. 按 (pool, win) 分组并按时间升序排列；对有 5h 账本条目的池，优先使用 5h 实测，避免周限覆盖 5h
  const poolsWith5hLedger = new Set();
  for (let i = 0; i < ledgerEntries.length; i += 1) {
    const e = ledgerEntries[i];
    if (e && e.pool && e.win === '5h') {
      poolsWith5hLedger.add(e.pool);
    }
  }

  const byPoolWin = new Map();
  for (let i = 0; i < ledgerEntries.length; i += 1) {
    const e = ledgerEntries[i];
    if (!e || !e.pool || !(Number(e.ts) > 0)) continue;
    const win = e.win === 'weekly' ? 'weekly' : '5h';
    if (win === 'weekly' && poolsWith5hLedger.has(e.pool)) continue;
    const key = `${e.pool}::${win}`;
    let arr = byPoolWin.get(key);
    if (!arr) {
      arr = [];
      byPoolWin.set(key, arr);
    }
    arr.push(e);
  }

  // 2.5 预先按 poolKey 分组并按 createdAtMs 升序排列，将区间匹配从 O(L×N) 降至 O((N+L)logN)
  const stepsByPool = new Map();
  for (let i = 0; i < n; i += 1) {
    const st = steps[i];
    if (!st || !st.poolKey) continue;
    const tMs = Number(st.createdAtMs) || 0;
    if (!(tMs > 0)) continue;
    let bucket = stepsByPool.get(st.poolKey);
    if (!bucket) {
      bucket = [];
      stepsByPool.set(st.poolKey, bucket);
    }
    bucket.push({
      idx: i,
      tMs,
      cidLower: st.cascadeId ? String(st.cascadeId).toLowerCase() : '',
    });
  }
  for (const bucket of stepsByPool.values()) {
    bucket.sort((a, b) => a.tMs - b.tMs || a.idx - b.idx);
  }

  // 3. 为每个 (pool, win) 的每个已结算区间将步骤缩放对账到实测 netDeltaPct
  for (const [key, list] of byPoolWin.entries()) {
    list.sort((a, b) => a.ts - b.ts);
    const [pool, win] = key.split('::');
    const poolSteps = stepsByPool.get(pool);
    if (!poolSteps || poolSteps.length === 0) continue;
    const observedBasis = win === 'weekly' ? 'weekly_observed' : '5h_observed';

    for (let j = 0; j < list.length; j += 1) {
      const entry = list[j];
      const netDelta = Number(entry.netDeltaPct ?? entry.netDelta5hPct ?? 0);
      if (!Number.isFinite(netDelta) || netDelta <= 0) continue;

      const endTs = Number(entry.ts);
      const prevEntryTs = j > 0 ? Number(list[j - 1].ts) : 0;
      const explicitPrevTs = Number(entry.prevTs) || 0;
      const candidateStart = Math.max(prevEntryTs, explicitPrevTs);
      const startTs =
        candidateStart > 0 && endTs - candidateStart <= QUOTA_LEDGER_MAX_INTERVAL_SPAN_MS
          ? candidateStart
          : endTs - Math.min(QUOTA_LEDGER_MAX_INTERVAL_SPAN_MS, 10 * 60 * 1000);

      const cascadeSet =
        Array.isArray(entry.cascadeIds) && entry.cascadeIds.length > 0
          ? new Set(entry.cascadeIds.map((id) => String(id).toLowerCase()))
          : null;

      // 二分定位首个 tMs > startTs 的步骤，再线性扫描至 tMs <= endTs
      let lo = 0;
      let hi = poolSteps.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (poolSteps[mid].tMs <= startTs) lo = mid + 1;
        else hi = mid;
      }

      // 优先匹配时间戳在 (startTs, endTs] 且命中 cascadeIds 的步骤；若无 cascadeIds 或未命中则按同池时间窗匹配
      const matchedIndices = [];
      const fallbackPoolIndices = [];
      for (let p = lo; p < poolSteps.length; p += 1) {
        const rec = poolSteps[p];
        if (rec.tMs > endTs) break;
        fallbackPoolIndices.push(rec.idx);
        if (cascadeSet && rec.cidLower && cascadeSet.has(rec.cidLower)) {
          matchedIndices.push(rec.idx);
        }
      }

      const targetIndices = matchedIndices.length > 0 ? matchedIndices : fallbackPoolIndices;
      if (targetIndices.length === 0) continue;

      let weightSum = 0;
      for (let k = 0; k < targetIndices.length; k += 1) {
        weightSum += priorWeights[targetIndices[k]];
      }
      if (!(weightSum > 0)) continue;

      for (let k = 0; k < targetIndices.length; k += 1) {
        const idx = targetIndices[k];
        const share = priorWeights[idx] / weightSum;
        results[idx] = {
          quotaPct: netDelta * share,
          quotaWin: win,
          quotaBasis: observedBasis,
          isWeeklyOnlyPool: win === 'weekly' && results[idx].isWeeklyOnlyPool,
        };
      }
    }
  }

  return results;
}

function isLedgerTestRuntime() {
  return (
    lsRuntimeEndpoint?.addr === 'test.invalid' ||
    String(process?.env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid'
  );
}

const defaultQuotaLedger = createQuotaLedger({
  loadState: () => {
    if (isLedgerTestRuntime()) return null;
    return loadJson(QUOTA_EFFICIENCY_LEDGER_FILE, null);
  },
  saveState: (payload) => {
    if (isLedgerTestRuntime()) return;
    if (typeof saveJsonAsync === 'function') {
      saveJsonAsync(QUOTA_EFFICIENCY_LEDGER_FILE, payload);
    } else {
      saveJson(QUOTA_EFFICIENCY_LEDGER_FILE, payload);
    }
  },
});

export function recordQuotaLedgerDelta(entry, opts) {
  return defaultQuotaLedger.recordDelta(entry, opts);
}

export function getQuotaLedgerEntries(filter) {
  return defaultQuotaLedger.getEntries(filter);
}

export function getQuotaLedgerSize() {
  return defaultQuotaLedger.size();
}

export function resetQuotaLedger() {
  return defaultQuotaLedger.reset();
}
