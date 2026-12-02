/**
 * @fileoverview 实验性配额预占估算器（`quota-reservation.mjs`）。
 *
 * 基于分布式配额租约（Per-Bucket / Per-Session Quota Lease）的行为特征：
 * 1. 5h 桶及周限桶各自独立追踪（支持错档触发）；
 * 2. 多高消耗会话并发时支持多笔租约线性叠加（如 0.5% / 1.0% / 2.0%+）；
 * 3. 在租约期内继续产生真实消耗时按单桶换算率扣减可退差额；
 * 4. 上游退还租约（同周期内 officialUsedPct 下降）时按 FIFO 精准核销并反向校准单桶费率；
 * 5. 轻量 O(1) 状态机 + DATA_DIR 节流持久化（保留最近 500 条事件，重启及热更新后自动恢复）。
 */

import { parseIsoMs } from '../trajectory-metrics.mjs';
import {
  QUOTA_RESERVATION_STATE_FILE,
  loadJson,
  lsRuntimeEndpoint,
  saveJson,
} from './config.mjs';
import { recordQuotaLedgerDelta } from './quota-ledger.mjs';

export const QR_LEASE_TTL_MS = 45 * 60 * 1000;
export const QR_LEASE_GRACE_MS = 15 * 60 * 1000;
export const QR_LEASE_IDLE_EXPIRY_MS = QR_LEASE_TTL_MS + QR_LEASE_GRACE_MS;
export const QR_LEASE_MAX_AGE_MS = 90 * 60 * 1000;
export const QR_PENDING_COST_TTL_MS = 60 * 1000;
export const QR_CONSUME_LAG_GRACE_MS = 25 * 1000;
export const QR_CYCLE_RESET_SHIFT_MS = 30 * 60 * 1000;
export const QR_MIN_JUMP_EXCESS_PCT = 0.35;
export const QR_COLD_START_JUMP_PCT = 0.45;
export const QR_COLD_START_MAX_COST_USD = 0.25;
export const QR_REFUND_EPSILON_PCT = 0.04;
export const QR_MIN_DISPLAY_RESERVED_PCT = 0.05;
export const QR_IDLE_CONFIRM_REFUND_MS = 5 * 60 * 1000;
export const QR_REFUND_CONFIRM_WINDOW_MS = 4 * 60 * 1000;
export const QR_REFUND_CONFIRM_MIN_SAMPLES = 4;
export const QR_RATE_BOUNCE_COOLDOWN_MS = 60 * 1000;
export const QR_RATE_WINDOW_SIZE = 20;
export const QR_RATE_OUTLIER_MIN_RATIO = 0.45;
export const QR_RATE_OUTLIER_MAX_RATIO = 2.0;
export const QR_RATE_DRIFT_STREAK = 5;
export const QR_CONSUME_MIN_SHORTFALL_PCT = 0.03;
export const QR_CONSUME_SHORTFALL_RATIO = 0.35;
export const QR_MODEL_RATE_MIN_UI_SAMPLES = 3;
export const QR_MODEL_SINGLE_DOMINANCE_RATIO = 0.95;
const QR_MAX_MODELS_PER_BUCKET = 16;
const QR_MAX_VARIANTS_PER_BUCKET = 32;
const QR_MAX_TRACKED_BUCKETS = 128;
const QR_MAX_ACTIVE_LEASES = 16;
const QR_MAX_EVENT_LOG = 500;
const QR_PERSIST_MIN_INTERVAL_MS = 5000;
const QR_STATE_SCHEMA_VERSION = 2;

function qrClamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function qrRound1(val) {
  return Math.round(val * 10) / 10;
}

function qrClampRate(rate) {
  if (!Number.isFinite(rate) || rate <= 0) return null;
  return qrClamp(rate, 0.005, 50);
}

function qrResolveExactUsedPct(poolObj, win) {
  const rawFrac =
    win === 'weekly' ? poolObj?.weeklyRemainingFraction : poolObj?.remainingFraction;
  if (rawFrac !== undefined && rawFrac !== null && Number.isFinite(Number(rawFrac))) {
    return qrClamp((1 - qrClamp(Number(rawFrac), 0, 1)) * 100, 0, 100);
  }
  const rawUsed = win === 'weekly' ? poolObj?.weeklyUsedPct : poolObj?.usedPct;
  if (rawUsed !== undefined && rawUsed !== null && Number.isFinite(Number(rawUsed))) {
    return qrClamp(Number(rawUsed), 0, 100);
  }
  return null;
}

function qrSumLeases(leases) {
  let sum = 0;
  for (let i = 0; i < leases.length; i += 1) {
    sum += Math.max(0, Number(leases[i]?.remainingPct) || 0);
  }
  return sum;
}

function qrConsumeLeasesFifo(leases, amountPct) {
  let left = Math.max(0, Number(amountPct) || 0);
  if (left <= 0 || leases.length === 0) return 0;
  let consumed = 0;
  for (let i = 0; i < leases.length && left > 1e-6; i += 1) {
    const cur = Math.max(0, Number(leases[i].remainingPct) || 0);
    const take = Math.min(cur, left);
    leases[i].remainingPct = cur - take;
    left -= take;
    consumed += take;
  }
  for (let i = leases.length - 1; i >= 0; i -= 1) {
    if (leases[i].remainingPct <= 1e-4) {
      leases.splice(i, 1);
    }
  }
  return consumed;
}

function qrComputeMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function qrRecordRateSample(state, sampleRate) {
  const clamped = qrClampRate(sampleRate);
  if (clamped === null) return false;
  const win = Array.isArray(state.rateWindow) ? state.rateWindow : (state.rateWindow = []);

  if (win.length >= 4) {
    const med = qrComputeMedian(win);
    const lowBound = med * QR_RATE_OUTLIER_MIN_RATIO;
    const highBound = med * QR_RATE_OUTLIER_MAX_RATIO;
    if (clamped < lowBound || clamped > highBound) {
      const side = clamped > highBound ? 1 : -1;
      if (state.rateOutlierSide !== side) {
        state.rateOutlierSide = side;
        state.rateOutlierBuf = [clamped];
      } else {
        state.rateOutlierBuf.push(clamped);
      }
      if (state.rateOutlierBuf.length >= QR_RATE_DRIFT_STREAK) {
        // 连续多次干净同向偏移（如账号套餐倍率变化），重置中位数窗口
        state.rateWindow = state.rateOutlierBuf.slice(-QR_RATE_WINDOW_SIZE);
        state.rateOutlierSide = 0;
        state.rateOutlierBuf = [];
        state.ratePctPerUsd = qrClampRate(qrComputeMedian(state.rateWindow));
        state.rateSamples += 1;
        return true;
      }
      return false;
    }
  }

  state.rateOutlierSide = 0;
  state.rateOutlierBuf = [];
  win.push(clamped);
  if (win.length > QR_RATE_WINDOW_SIZE) {
    win.splice(0, win.length - QR_RATE_WINDOW_SIZE);
  }
  state.ratePctPerUsd = qrClampRate(qrComputeMedian(win));
  state.rateSamples += 1;
  return true;
}

function qrResolveEffectiveRate(state, officialUsedPct, cycleCostUsd) {
  if (state.ratePctPerUsd !== null && Number.isFinite(state.ratePctPerUsd)) {
    return state.ratePctPerUsd;
  }
  if (cycleCostUsd >= 0.5 && officialUsedPct >= 0.3) {
    return qrClampRate(officialUsedPct / cycleCostUsd);
  }
  return null;
}

function qrPruneExpiredLeases(state, nowMs) {
  if (state.activeLeases.length === 0) return;
  for (let i = state.activeLeases.length - 1; i >= 0; i -= 1) {
    const lease = state.activeLeases[i];
    const lastActiveMs = lease.lastTouchedMs || lease.createdAtMs || 0;
    const idleExpired = lastActiveMs > 0 && nowMs - lastActiveMs >= QR_LEASE_IDLE_EXPIRY_MS;
    const maxAgeExpired = nowMs - (lease.createdAtMs || 0) >= QR_LEASE_MAX_AGE_MS;
    if (idleExpired || maxAgeExpired) {
      state.activeLeases.splice(i, 1);
    }
  }
}

function qrFormatOutput(state, officialUsedPct) {
  const rawSum = qrSumLeases(state.activeLeases);
  let dropOffset = 0;
  if (state.pendingDrop && Number.isFinite(state.pendingDrop.preDropUsedPct)) {
    const costSinceDrop = Math.max(
      0,
      Number(state.lastCycleCostUsd || 0) - Number(state.pendingDrop.preDropCostUsd || 0)
    );
    const expectedSinceDrop =
      state.ratePctPerUsd !== null && Number.isFinite(state.ratePctPerUsd)
        ? costSinceDrop * state.ratePctPerUsd
        : 0;
    dropOffset = Math.max(0, state.pendingDrop.preDropUsedPct + expectedSinceDrop - officialUsedPct);
  }
  const visibleRaw = Math.max(0, rawSum - dropOffset);
  const rawReserved = qrClamp(visibleRaw, 0, officialUsedPct);
  if (rawReserved < QR_MIN_DISPLAY_RESERVED_PCT) {
    return {
      reservedPct: 0,
      reservedLeaseCount: 0,
      reservedExpiresAtMs: null,
    };
  }
  const rounded = qrClamp(qrRound1(rawReserved), 0, qrRound1(officialUsedPct));
  let earliestExpiresAtMs = null;
  for (let i = 0; i < state.activeLeases.length; i += 1) {
    const exp =
      (state.activeLeases[i].lastTouchedMs || state.activeLeases[i].createdAtMs || 0) +
      QR_LEASE_TTL_MS;
    if (exp > 0 && (earliestExpiresAtMs === null || exp < earliestExpiresAtMs)) {
      earliestExpiresAtMs = exp;
    }
  }
  return {
    reservedPct: rounded,
    reservedLeaseCount: state.activeLeases.length,
    reservedExpiresAtMs: earliestExpiresAtMs,
  };
}

function qrSanitizePersistedLeases(rawLeases) {
  if (!Array.isArray(rawLeases)) return [];
  const out = [];
  for (let i = 0; i < rawLeases.length && out.length < QR_MAX_ACTIVE_LEASES; i += 1) {
    const item = rawLeases[i];
    if (!item || typeof item !== 'object') continue;
    const rem = Number(item.remainingPct);
    const amt = Number(item.amountPct);
    const createdAtMs = Number(item.createdAtMs) || 0;
    const lastTouchedMs = Number(item.lastTouchedMs) || createdAtMs;
    if (!Number.isFinite(rem) || rem <= 1e-4) continue;
    out.push({
      amountPct: Number.isFinite(amt) && amt > 0 ? amt : rem,
      remainingPct: rem,
      createdAtMs,
      lastTouchedMs,
      sessionCount: Math.max(1, Number(item.sessionCount) || 1),
    });
  }
  return out;
}

function qrSanitizePersistedPendingDrop(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const preDropUsedPct = Number(raw.preDropUsedPct);
  const lowestUsedPct = Number(raw.lowestUsedPct);
  const dropPct = Number(raw.dropPct);
  const droppedAtMs = Number(raw.droppedAtMs) || 0;
  if (!Number.isFinite(preDropUsedPct) || !Number.isFinite(lowestUsedPct) || !Number.isFinite(dropPct) || dropPct <= 0 || droppedAtMs <= 0) {
    return null;
  }
  return {
    preDropUsedPct: qrClamp(preDropUsedPct, 0, 100),
    preDropCostUsd: Math.max(0, Number(raw.preDropCostUsd) || 0),
    dropPct: qrClamp(dropPct, 0, 100),
    droppedAtMs,
    lowSamples: Math.max(1, Math.floor(Number(raw.lowSamples) || 1)),
    lowestUsedPct: qrClamp(lowestUsedPct, 0, 100),
  };
}

function qrSanitizeModelCosts(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    const cleanKey = String(k || '').trim();
    const num = Number(v);
    if (cleanKey && Number.isFinite(num) && num > 0) {
      out[cleanKey] = num;
    }
  }
  return out;
}

function qrSanitizePersistedModelRates(
  raw,
  { preserveRate = true, maxEntries = QR_MAX_MODELS_PER_BUCKET } = {}
) {
  const out = {};
  if (!preserveRate || !raw || typeof raw !== 'object') return out;
  const entries = Object.entries(raw).slice(-maxEntries);
  for (const [k, item] of entries) {
    const cleanKey = String(k || '').trim();
    if (!cleanKey || !item || typeof item !== 'object') continue;
    const rateWindow = Array.isArray(item.rateWindow)
      ? item.rateWindow
          .map((v) => qrClampRate(Number(v)))
          .filter((v) => v !== null)
          .slice(-QR_RATE_WINDOW_SIZE)
      : [];
    const rate =
      rateWindow.length > 0
        ? qrClampRate(qrComputeMedian(rateWindow))
        : item.ratePctPerUsd !== undefined && item.ratePctPerUsd !== null
          ? qrClampRate(Number(item.ratePctPerUsd))
          : null;
    if (rate === null) continue;
    out[cleanKey] = {
      ratePctPerUsd: rate,
      rateSamples: Math.max(rateWindow.length, Math.floor(Number(item.rateSamples) || 0)),
      rateWindow,
      rateOutlierSide: 0,
      rateOutlierBuf: [],
      lastSeenMs: Math.max(0, Number(item.lastSeenMs) || 0),
    };
  }
  return out;
}

function qrGetOrCreateRateEntry(map, key, maxEntries, nowMs) {
  if (map[key]) return map[key];
  const keys = Object.keys(map);
  if (keys.length >= maxEntries) {
    let oldestKey = keys[0];
    let oldestMs = Number(map[oldestKey]?.lastSeenMs || 0);
    for (let i = 1; i < keys.length; i += 1) {
      const candidateMs = Number(map[keys[i]]?.lastSeenMs || 0);
      if (candidateMs < oldestMs) {
        oldestMs = candidateMs;
        oldestKey = keys[i];
      }
    }
    if (oldestKey) delete map[oldestKey];
  }
  const entry = {
    ratePctPerUsd: null,
    rateSamples: 0,
    rateWindow: [],
    rateOutlierSide: 0,
    rateOutlierBuf: [],
    lastSeenMs: nowMs,
  };
  map[key] = entry;
  return entry;
}

function qrGetOrCreateModelRate(st, modelKey, nowMs) {
  const map = st.modelRates && typeof st.modelRates === 'object' ? st.modelRates : (st.modelRates = {});
  return qrGetOrCreateRateEntry(map, modelKey, QR_MAX_MODELS_PER_BUCKET, nowMs);
}

function qrGetOrCreateVariantRate(st, variantKey, nowMs) {
  const map =
    st.variantRates && typeof st.variantRates === 'object' ? st.variantRates : (st.variantRates = {});
  return qrGetOrCreateRateEntry(map, variantKey, QR_MAX_VARIANTS_PER_BUCKET, nowMs);
}

function qrEstimateModelWeightedPct(st, deltaModelCosts, totalDeltaCostUsd, fallbackRate) {
  if (fallbackRate === null || !Number.isFinite(fallbackRate) || totalDeltaCostUsd <= 0) return 0;
  const modelRates = st.modelRates && typeof st.modelRates === 'object' ? st.modelRates : null;
  if (!modelRates || !deltaModelCosts || typeof deltaModelCosts !== 'object') {
    return totalDeltaCostUsd * fallbackRate;
  }
  let attributedCost = 0;
  let weightedPct = 0;
  let usedPerModel = false;
  for (const [mKey, costDelta] of Object.entries(deltaModelCosts)) {
    if (!Number.isFinite(costDelta) || costDelta <= 0) continue;
    attributedCost += costDelta;
    const mr = modelRates[mKey];
    if (mr && mr.rateSamples >= 2 && Number.isFinite(mr.ratePctPerUsd) && mr.ratePctPerUsd > 0) {
      weightedPct += costDelta * mr.ratePctPerUsd;
      usedPerModel = true;
    } else {
      weightedPct += costDelta * fallbackRate;
    }
  }
  if (!usedPerModel || attributedCost <= 0) {
    return totalDeltaCostUsd * fallbackRate;
  }
  const unattributedCost = Math.max(0, totalDeltaCostUsd - attributedCost);
  return weightedPct + unattributedCost * fallbackRate;
}

function qrBuildPoolRateEstimate(st5h, stWk) {
  const raw5hPool =
    st5h && st5h.rateSamples >= QR_MODEL_RATE_MIN_UI_SAMPLES && Number.isFinite(st5h.ratePctPerUsd)
      ? st5h.ratePctPerUsd
      : null;
  const rawWkPool =
    stWk && stWk.rateSamples >= QR_MODEL_RATE_MIN_UI_SAMPLES && Number.isFinite(stWk.ratePctPerUsd)
      ? stWk.ratePctPerUsd
      : null;
  const rate5hPool = raw5hPool !== null ? +raw5hPool.toFixed(4) : null;
  const rateWkPool = rawWkPool !== null ? +rawWkPool.toFixed(4) : null;

  const modelKeys = new Set([
    ...Object.keys(st5h?.modelRates || {}),
    ...Object.keys(stWk?.modelRates || {}),
  ]);
  const models = [];
  for (const model of modelKeys) {
    const m5 = st5h?.modelRates?.[model] || null;
    const mw = stWk?.modelRates?.[model] || null;
    const rawR5 =
      m5 && m5.rateSamples >= QR_MODEL_RATE_MIN_UI_SAMPLES && Number.isFinite(m5.ratePctPerUsd)
        ? m5.ratePctPerUsd
        : null;
    const rawRw =
      mw && mw.rateSamples >= QR_MODEL_RATE_MIN_UI_SAMPLES && Number.isFinite(mw.ratePctPerUsd)
        ? mw.ratePctPerUsd
        : null;
    if (rawR5 === null && rawRw === null) continue;
    models.push({
      model,
      rate5hPctPerUsd: rawR5 !== null ? +rawR5.toFixed(4) : null,
      rateWeeklyPctPerUsd: rawRw !== null ? +rawRw.toFixed(4) : null,
      eqFull5hUsd: rawR5 ? +(100 / rawR5).toFixed(1) : null,
      eqFullWeeklyUsd: rawRw ? +(100 / rawRw).toFixed(1) : null,
      multiplier: null,
      samples: Math.max(m5?.rateSamples || 0, mw?.rateSamples || 0),
      _rawR5: rawR5,
      _rawRw: rawRw,
    });
  }

  if (models.length >= 2) {
    const allHave5h = models.every((m) => m._rawR5 !== null);
    const allHaveWk = models.every((m) => m._rawRw !== null);
    const basisList = allHave5h
      ? models.map((m) => m._rawR5)
      : allHaveWk
        ? models.map((m) => m._rawRw)
        : null;
    if (basisList) {
      const minBasis = Math.min(...basisList);
      if (minBasis > 0) {
        for (let i = 0; i < models.length; i += 1) {
          models[i].multiplier = +(basisList[i] / minBasis).toFixed(1);
        }
      }
    }
  }

  models.sort(
    (a, b) =>
      (b.multiplier ?? 0) - (a.multiplier ?? 0) ||
      (b._rawR5 ?? b._rawRw ?? 0) - (a._rawR5 ?? a._rawRw ?? 0) ||
      b.samples - a.samples ||
      a.model.localeCompare(b.model)
  );
  for (const m of models) {
    delete m._rawR5;
    delete m._rawRw;
  }

  if (models.length === 0 && rate5hPool === null && rateWkPool === null) {
    return null;
  }

  return {
    rate5hPctPerUsd: rate5hPool,
    rateWeeklyPctPerUsd: rateWkPool,
    eqFull5hUsd: raw5hPool ? +(100 / raw5hPool).toFixed(1) : null,
    eqFullWeeklyUsd: rawWkPool ? +(100 / rawWkPool).toFixed(1) : null,
    samples5h: st5h?.rateSamples || 0,
    samplesWeekly: stWk?.rateSamples || 0,
    models,
  };
}

function qrSanitizePersistedBucket(raw, { preserveRate = true } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const lastOfficial =
    raw.lastOfficialUsedPct !== undefined &&
    raw.lastOfficialUsedPct !== null &&
    Number.isFinite(Number(raw.lastOfficialUsedPct))
      ? qrClamp(Number(raw.lastOfficialUsedPct), 0, 100)
      : null;
  const rateWindow =
    preserveRate && Array.isArray(raw.rateWindow)
      ? raw.rateWindow
          .map((v) => qrClampRate(Number(v)))
          .filter((v) => v !== null)
          .slice(-QR_RATE_WINDOW_SIZE)
      : [];
  const rate = preserveRate
    ? rateWindow.length > 0
      ? qrClampRate(qrComputeMedian(rateWindow))
      : raw.ratePctPerUsd !== undefined && raw.ratePctPerUsd !== null
        ? qrClampRate(Number(raw.ratePctPerUsd))
        : null
    : null;
  return {
    resetTimeMs: Math.max(0, Number(raw.resetTimeMs) || 0),
    lastQuotaTs: Math.max(0, Number(raw.lastQuotaTs) || 0),
    lastOfficialUsedPct: lastOfficial,
    lastCycleCostUsd: Math.max(0, Number(raw.lastCycleCostUsd) || 0),
    lastModelCostsUsd: qrSanitizeModelCosts(raw.lastModelCostsUsd),
    lastVariantCostsUsd: qrSanitizeModelCosts(raw.lastVariantCostsUsd),
    lastUnpricedCalls: Math.max(0, Number(raw.lastUnpricedCalls) || 0),
    pendingCostUsd: 0,
    pendingCostAtMs: 0,
    pendingCostSinceMs: 0,
    pendingModelCostsUsd: {},
    pendingVariantCostsUsd: {},
    ratePctPerUsd: rate,
    rateSamples: preserveRate ? Math.max(rateWindow.length, Math.floor(Number(raw.rateSamples) || 0)) : 0,
    rateWindow,
    rateOutlierSide: 0,
    rateOutlierBuf: [],
    modelRates: qrSanitizePersistedModelRates(raw.modelRates, { preserveRate }),
    variantRates: qrSanitizePersistedModelRates(raw.variantRates, {
      preserveRate,
      maxEntries: QR_MAX_VARIANTS_PER_BUCKET,
    }),
    activeLeases: qrSanitizePersistedLeases(raw.activeLeases),
    pendingDrop: preserveRate ? qrSanitizePersistedPendingDrop(raw.pendingDrop) : null,
    lastBounceAtMs: Math.max(0, Number(raw.lastBounceAtMs) || 0),
    lastRefundAtMs: Math.max(0, Number(raw.lastRefundAtMs) || 0),
    lastRefundPct: Math.max(0, Number(raw.lastRefundPct) || 0),
    lastSettledTs: Math.max(0, Number(raw.lastSettledTs) || 0),
  };
}

/**
 * 创建独立的配额预占状态追踪器（支持可选持久化钩子及单元测试隔离）。
 *
 * @param {{
 *   loadState?: () => object|null,
 *   saveState?: (payload: object) => void,
 *   onSettledDelta?: (entry: object) => void,
 * }} [options]
 */
export function createQuotaReservationTracker({
  loadState = null,
  saveState = null,
  onSettledDelta = null,
} = {}) {
  const buckets = new Map();
  const eventLog = [];
  let hydrated = typeof loadState !== 'function';
  let lastPersistMs = 0;

  function ensureHydrated() {
    if (hydrated) return;
    hydrated = true;
    try {
      const persisted = loadState?.();
      if (!persisted || typeof persisted !== 'object') return;
      const isCurrentSchema = Number(persisted.version) === QR_STATE_SCHEMA_VERSION;
      if (persisted.buckets && typeof persisted.buckets === 'object') {
        const entries = Object.entries(persisted.buckets).slice(-QR_MAX_TRACKED_BUCKETS);
        for (const [k, rawSt] of entries) {
          // 从 v1 升级到 v2 时丢弃旧版可能被双副本抖动污染的 EMA 费率，保留历史事件日志
          const clean = qrSanitizePersistedBucket(rawSt, { preserveRate: isCurrentSchema });
          if (k && clean) {
            buckets.set(k, clean);
          }
        }
      }
      if (Array.isArray(persisted.events)) {
        const recent = persisted.events
          .filter((e) => e && typeof e === 'object' && typeof e.ts === 'string')
          .slice(-QR_MAX_EVENT_LOG);
        eventLog.push(...recent);
      }
    } catch {
      // 忽略损坏的持久化状态，自动从空白基线重建
    }
  }

  function serializeState(nowMs = Date.now()) {
    const serializedBuckets = {};
    for (const [k, st] of buckets.entries()) {
      const serializedModelRates = {};
      for (const [mKey, mr] of Object.entries(st.modelRates || {})) {
        if (!mr || mr.ratePctPerUsd === null) continue;
        serializedModelRates[mKey] = {
          ratePctPerUsd: mr.ratePctPerUsd,
          rateSamples: mr.rateSamples,
          rateWindow: mr.rateWindow,
          lastSeenMs: mr.lastSeenMs,
        };
      }
      const serializedVariantRates = {};
      for (const [vKey, vr] of Object.entries(st.variantRates || {})) {
        if (!vr || vr.ratePctPerUsd === null) continue;
        serializedVariantRates[vKey] = {
          ratePctPerUsd: vr.ratePctPerUsd,
          rateSamples: vr.rateSamples,
          rateWindow: vr.rateWindow,
          lastSeenMs: vr.lastSeenMs,
        };
      }
      serializedBuckets[k] = {
        resetTimeMs: st.resetTimeMs,
        lastQuotaTs: st.lastQuotaTs,
        lastOfficialUsedPct: st.lastOfficialUsedPct,
        lastCycleCostUsd: st.lastCycleCostUsd,
        lastModelCostsUsd: st.lastModelCostsUsd || {},
        lastVariantCostsUsd: st.lastVariantCostsUsd || {},
        lastUnpricedCalls: st.lastUnpricedCalls,
        ratePctPerUsd: st.ratePctPerUsd,
        rateSamples: st.rateSamples,
        rateWindow: st.rateWindow,
        modelRates: serializedModelRates,
        variantRates: serializedVariantRates,
        activeLeases: st.activeLeases,
        pendingDrop: st.pendingDrop,
        lastBounceAtMs: st.lastBounceAtMs,
        lastRefundAtMs: st.lastRefundAtMs,
        lastRefundPct: st.lastRefundPct,
        lastSettledTs: st.lastSettledTs || 0,
      };
    }
    return {
      version: QR_STATE_SCHEMA_VERSION,
      savedAt: new Date(nowMs).toISOString(),
      buckets: serializedBuckets,
      events: eventLog.slice(-QR_MAX_EVENT_LOG),
    };
  }

  function persistIfNeeded(eventKind, nowMs) {
    if (typeof saveState !== 'function') return;
    if (
      !eventKind ||
      eventKind === 'idle' ||
      eventKind === 'lag_pending' ||
      eventKind === 'drop_pending' ||
      eventKind === 'replica_flip'
    ) {
      return;
    }
    const isUrgent =
      eventKind === 'lease' ||
      eventKind === 'refund' ||
      eventKind === 'reset' ||
      eventKind === 'expire';
    if (!isUrgent && lastPersistMs > 0 && nowMs - lastPersistMs < QR_PERSIST_MIN_INTERVAL_MS) {
      return;
    }
    lastPersistMs = nowMs;
    try {
      saveState(serializeState(nowMs));
    } catch {
      // 持久化失败不影响内存态主流程
    }
  }

  function appendEventLog(entry, nowMs) {
    eventLog.push(entry);
    if (eventLog.length > QR_MAX_EVENT_LOG) {
      eventLog.splice(0, eventLog.length - QR_MAX_EVENT_LOG);
    }
    persistIfNeeded(entry.event, nowMs);
  }

  function getOrCreateBucket(bucketKey) {
    let st = buckets.get(bucketKey);
    if (st) {
      buckets.delete(bucketKey);
      buckets.set(bucketKey, st);
      return st;
    }
    if (buckets.size >= QR_MAX_TRACKED_BUCKETS) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey !== undefined) buckets.delete(oldestKey);
    }
    st = {
      resetTimeMs: 0,
      lastQuotaTs: 0,
      lastOfficialUsedPct: null,
      lastCycleCostUsd: 0,
      lastModelCostsUsd: {},
      lastVariantCostsUsd: {},
      lastUnpricedCalls: 0,
      pendingCostUsd: 0,
      pendingCostAtMs: 0,
      pendingCostSinceMs: 0,
      pendingModelCostsUsd: {},
      pendingVariantCostsUsd: {},
      ratePctPerUsd: null,
      rateSamples: 0,
      rateWindow: [],
      rateOutlierSide: 0,
      rateOutlierBuf: [],
      modelRates: {},
      variantRates: {},
      activeLeases: [],
      pendingDrop: null,
      lastBounceAtMs: 0,
      lastRefundAtMs: 0,
      lastRefundPct: 0,
      lastSettledTs: 0,
    };
    buckets.set(bucketKey, st);
    return st;
  }

  function observeBucket({
    bucketKey,
    poolKey = '',
    win = '',
    endpointId = '',
    accountScope = '',
    officialUsedPct,
    resetTimeMs = 0,
    quotaFetchedAtMs = 0,
    cycleCostUsd = 0,
    modelCostsUsd = null,
    variantCostsUsd = null,
    unpricedCalls = 0,
    poolLastActivityMs = 0,
    activeSessionCount10m = 0,
    recent10mCostUsd = 0,
    recentModes = null,
    recentCascadeIds = null,
    recordLedger = false,
    nowMs = Date.now(),
  }) {
    if (officialUsedPct === null || !Number.isFinite(officialUsedPct)) {
      return { reservedPct: 0, reservedLeaseCount: 0, reservedExpiresAtMs: null };
    }
    ensureHydrated();
    const safeUsed = qrClamp(Number(officialUsedPct), 0, 100);
    const safeCost = Math.max(0, Number(cycleCostUsd) || 0);
    const safeModelCosts = qrSanitizeModelCosts(modelCostsUsd);
    const safeVariantCosts = qrSanitizeModelCosts(variantCostsUsd);
    const safeUnpriced = Math.max(0, Number(unpricedCalls) || 0);
    const safeResetMs = Number(resetTimeMs) > 0 ? Number(resetTimeMs) : 0;
    const safeFetchTs = Number(quotaFetchedAtMs) > 0 ? Number(quotaFetchedAtMs) : nowMs;
    const safeSess10m = Math.max(0, Number(activeSessionCount10m) || 0);
    const safeCost10m = Math.max(0, Number(recent10mCostUsd) || 0);
    const parsedParts = String(bucketKey || '').split('::');
    const logEndpoint = endpointId || parsedParts[0] || 'local';
    const logAccountScope = accountScope || parsedParts[1] || '';
    const logPool = poolKey || parsedParts[2] || '';
    const logWin = win || parsedParts[3] || '';
    const st = getOrCreateBucket(bucketKey);

    const recordLog = (event, fields = {}) => {
      appendEventLog(
        {
          ts: new Date(nowMs).toISOString(),
          pool: logPool,
          win: logWin,
          event,
          usedPct: +safeUsed.toFixed(3),
          dUsed: +(Number(fields.deltaOfficial) || 0).toFixed(3),
          costUsd: +safeCost.toFixed(4),
          dCost: +(Number(fields.rawDeltaCost) || 0).toFixed(4),
          expPct: +(Number(fields.expectedDeltaPct) || 0).toFixed(3),
          excessPct: +(Number(fields.excessPct) || 0).toFixed(3),
          rate: st.ratePctPerUsd !== null ? +st.ratePctPerUsd.toFixed(4) : null,
          rsvPct: Number(fields.reservedPct) || 0,
          leases: Number(fields.reservedLeaseCount) || 0,
          sess10m: safeSess10m,
          cost10m: +safeCost10m.toFixed(4),
        },
        nowMs
      );
    };

    // 1. 周期重置检测：静默忽略 0% 空闲池的滑动重置时间漂移；真正跨周期时清空租约但保留单桶及单模型费率
    const resetShifted =
      safeResetMs > 0 &&
      st.resetTimeMs > 0 &&
      Math.abs(safeResetMs - st.resetTimeMs) > QR_CYCLE_RESET_SHIFT_MS;
    const rolloverDrop =
      st.lastOfficialUsedPct !== null && st.lastOfficialUsedPct >= 5 && safeUsed < 1;
    if (resetShifted || rolloverDrop) {
      const prevUsed = st.lastOfficialUsedPct ?? 0;
      const isIdleZeroDrift =
        !rolloverDrop &&
        prevUsed < 0.05 &&
        safeUsed < 0.05 &&
        st.activeLeases.length === 0 &&
        st.pendingDrop === null;
      st.resetTimeMs = safeResetMs;
      st.lastQuotaTs = safeFetchTs;
      st.lastOfficialUsedPct = safeUsed;
      st.lastCycleCostUsd = safeCost;
      st.lastModelCostsUsd = safeModelCosts;
      st.lastVariantCostsUsd = safeVariantCosts;
      st.lastUnpricedCalls = safeUnpriced;
      if (isIdleZeroDrift) {
        return qrFormatOutput(st, safeUsed);
      }
      st.pendingCostUsd = 0;
      st.pendingCostAtMs = 0;
      st.pendingCostSinceMs = 0;
      st.pendingModelCostsUsd = {};
      st.pendingVariantCostsUsd = {};
      st.activeLeases = [];
      st.pendingDrop = null;
      st.lastSettledTs = nowMs;
      const out = qrFormatOutput(st, safeUsed);
      recordLog('reset', { deltaOfficial: safeUsed - prevUsed, ...out });
      return out;
    }

    // 2. 首次观测：建立基线并按当前周期已有消耗做冷启动费率估计（不入中位数样本池）
    if (st.lastOfficialUsedPct === null) {
      st.resetTimeMs = safeResetMs;
      st.lastQuotaTs = safeFetchTs;
      st.lastOfficialUsedPct = safeUsed;
      st.lastCycleCostUsd = safeCost;
      st.lastModelCostsUsd = safeModelCosts;
      st.lastVariantCostsUsd = safeVariantCosts;
      st.lastUnpricedCalls = safeUnpriced;
      st.lastSettledTs = nowMs;
      if (safeCost >= 0.5 && safeUsed >= 0.3) {
        st.ratePctPerUsd = qrClampRate(safeUsed / safeCost);
        st.rateSamples = 1;
      }
      const out = qrFormatOutput(st, safeUsed);
      recordLog('baseline', out);
      return out;
    }

    if (safeResetMs > 0 && st.resetTimeMs === 0) {
      st.resetTimeMs = safeResetMs;
    }

    // 3. 同一份缓存配额响应：跳过重复差分，仅补齐缺失的单模型基线并检查租约超时清理
    const isFreshSample =
      safeFetchTs !== st.lastQuotaTs || Math.abs(safeUsed - st.lastOfficialUsedPct) > 1e-4;
    if (!isFreshSample) {
      if (
        Object.keys(st.lastModelCostsUsd || {}).length === 0 &&
        Object.keys(safeModelCosts).length > 0
      ) {
        st.lastModelCostsUsd = safeModelCosts;
      }
      if (
        Object.keys(st.lastVariantCostsUsd || {}).length === 0 &&
        Object.keys(safeVariantCosts).length > 0
      ) {
        st.lastVariantCostsUsd = safeVariantCosts;
      }
      const beforeCachePrune = st.activeLeases.length;
      qrPruneExpiredLeases(st, nowMs);
      const out = qrFormatOutput(st, safeUsed);
      if (beforeCachePrune > st.activeLeases.length) {
        recordLog('expire', out);
      }
      return out;
    }

    const deltaOfficial = safeUsed - st.lastOfficialUsedPct;
    const rawDeltaCost = Math.max(0, safeCost - st.lastCycleCostUsd);
    const prevModelCosts = st.lastModelCostsUsd && typeof st.lastModelCostsUsd === 'object' ? st.lastModelCostsUsd : {};
    const hasValidPrevModelBaseline =
      st.lastCycleCostUsd <= 1e-6 || Object.keys(prevModelCosts).length > 0;
    const rawDeltaModelCosts = {};
    let totalModelDeltaUsd = 0;
    let dominantModelKey = '';
    let dominantModelDeltaUsd = 0;
    if (hasValidPrevModelBaseline) {
      for (const [mKey, curModelCost] of Object.entries(safeModelCosts)) {
        const prevModelCost = Number(prevModelCosts[mKey]) || 0;
        const dModel = curModelCost - prevModelCost;
        if (dModel > 1e-6) {
          rawDeltaModelCosts[mKey] = dModel;
          totalModelDeltaUsd += dModel;
          if (dModel > dominantModelDeltaUsd) {
            dominantModelDeltaUsd = dModel;
            dominantModelKey = mKey;
          }
        }
      }
    }
    const modelDeltaMatchesTotal =
      totalModelDeltaUsd > 0 && totalModelDeltaUsd <= rawDeltaCost * 1.15 + 0.01;
    const isPureSingleModelStep = Boolean(
      hasValidPrevModelBaseline &&
        modelDeltaMatchesTotal &&
        dominantModelKey &&
        dominantModelDeltaUsd / totalModelDeltaUsd >= QR_MODEL_SINGLE_DOMINANCE_RATIO &&
        dominantModelDeltaUsd >= 0.04
    );
    const prevVariantCosts =
      st.lastVariantCostsUsd && typeof st.lastVariantCostsUsd === 'object'
        ? st.lastVariantCostsUsd
        : {};
    const hasValidPrevVariantBaseline =
      st.lastCycleCostUsd <= 1e-6 || Object.keys(prevVariantCosts).length > 0;
    const rawDeltaVariantCosts = {};
    let totalVariantDeltaUsd = 0;
    let dominantVariantKey = '';
    let dominantVariantDeltaUsd = 0;
    if (hasValidPrevVariantBaseline) {
      for (const [vKey, curVariantCost] of Object.entries(safeVariantCosts)) {
        const prevVariantCost = Number(prevVariantCosts[vKey]) || 0;
        const dVar = curVariantCost - prevVariantCost;
        if (dVar > 1e-6) {
          rawDeltaVariantCosts[vKey] = dVar;
          totalVariantDeltaUsd += dVar;
          if (dVar > dominantVariantDeltaUsd) {
            dominantVariantDeltaUsd = dVar;
            dominantVariantKey = vKey;
          }
        }
      }
    }
    const variantDeltaMatchesTotal =
      totalVariantDeltaUsd > 0 && totalVariantDeltaUsd <= rawDeltaCost * 1.15 + 0.01;
    const isPureSingleVariantStep = Boolean(
      hasValidPrevVariantBaseline &&
        variantDeltaMatchesTotal &&
        dominantVariantKey &&
        dominantVariantDeltaUsd / totalVariantDeltaUsd >= QR_MODEL_SINGLE_DOMINANCE_RATIO &&
        dominantVariantDeltaUsd >= 0.04
    );
    const deltaUnpriced = Math.max(0, safeUnpriced - st.lastUnpricedCalls);
    const pendingValid =
      st.pendingCostUsd > 0 && nowMs - st.pendingCostAtMs <= QR_PENDING_COST_TTL_MS;
    const effectiveDeltaCost = rawDeltaCost + (pendingValid ? st.pendingCostUsd : 0);
    const effectiveDeltaModelCosts = { ...rawDeltaModelCosts };
    if (pendingValid && st.pendingModelCostsUsd && typeof st.pendingModelCostsUsd === 'object') {
      for (const [mKey, pCost] of Object.entries(st.pendingModelCostsUsd)) {
        if (Number.isFinite(pCost) && pCost > 0) {
          effectiveDeltaModelCosts[mKey] = (effectiveDeltaModelCosts[mKey] || 0) + pCost;
        }
      }
    }
    const effectiveDeltaVariantCosts = { ...rawDeltaVariantCosts };
    if (pendingValid && st.pendingVariantCostsUsd && typeof st.pendingVariantCostsUsd === 'object') {
      for (const [vKey, pCost] of Object.entries(st.pendingVariantCostsUsd)) {
        if (Number.isFinite(pCost) && pCost > 0) {
          effectiveDeltaVariantCosts[vKey] = (effectiveDeltaVariantCosts[vKey] || 0) + pCost;
        }
      }
    }
    const rate = qrResolveEffectiveRate(st, safeUsed, safeCost);
    let expectedDeltaPct = qrEstimateModelWeightedPct(
      st,
      effectiveDeltaModelCosts,
      effectiveDeltaCost,
      rate
    );
    let excessPct = deltaOfficial - expectedDeltaPct;
    const isIdleRefundReady =
      poolLastActivityMs > 0 && nowMs - poolLastActivityMs >= QR_IDLE_CONFIRM_REFUND_MS;
    let eventKind = 'idle';

    const clearPendingCost = () => {
      st.pendingCostUsd = 0;
      st.pendingCostAtMs = 0;
      st.pendingCostSinceMs = 0;
      st.pendingModelCostsUsd = {};
      st.pendingVariantCostsUsd = {};
    };

    const confirmRefund = (refundedPct, { keepPendingCost = false } = {}) => {
      const amt = Math.max(0, Number(refundedPct) || 0);
      if (amt > 0) {
        qrConsumeLeasesFifo(st.activeLeases, amt);
      }
      st.lastRefundAtMs = nowMs;
      st.lastRefundPct = amt;
      st.lastBounceAtMs = nowMs;
      st.pendingDrop = null;
      if (!keepPendingCost) {
        clearPendingCost();
      }
      if (qrSumLeases(st.activeLeases) < QR_MIN_DISPLAY_RESERVED_PCT) {
        st.activeLeases = [];
      }
      eventKind = 'refund';
    };

    if (deltaOfficial <= -QR_REFUND_EPSILON_PCT) {
      // 4A. 同周期余额回升：区分「静默到期真退还」及「活跃期双副本回落待确认」
      const prevHigh = st.pendingDrop
        ? Math.max(st.pendingDrop.preDropUsedPct, st.lastOfficialUsedPct)
        : st.lastOfficialUsedPct;
      const totalDrop = Math.max(0, prevHigh - safeUsed);
      st.lastBounceAtMs = nowMs;
      clearPendingCost();

      if (isIdleRefundReady) {
        confirmRefund(totalDrop);
      } else if (st.pendingDrop) {
        st.pendingDrop.preDropUsedPct = prevHigh;
        st.pendingDrop.lowestUsedPct = Math.min(st.pendingDrop.lowestUsedPct, safeUsed);
        st.pendingDrop.dropPct = Math.max(0, prevHigh - st.pendingDrop.lowestUsedPct);
        st.pendingDrop.lowSamples += 1;
        if (
          st.pendingDrop.lowSamples >= QR_REFUND_CONFIRM_MIN_SAMPLES &&
          nowMs - st.pendingDrop.droppedAtMs >= QR_REFUND_CONFIRM_WINDOW_MS
        ) {
          confirmRefund(st.pendingDrop.dropPct);
        } else {
          eventKind = 'drop_pending';
        }
      } else {
        st.pendingDrop = {
          preDropUsedPct: st.lastOfficialUsedPct,
          preDropCostUsd: st.lastCycleCostUsd,
          dropPct: -deltaOfficial,
          droppedAtMs: nowMs,
          lowSamples: 1,
          lowestUsedPct: safeUsed,
        };
        eventKind = 'drop_pending';
      }
    } else if (st.pendingDrop) {
      // 4B-Pending. 当前处于回落观察窗内：判断是「弹回高副本」「正常消耗自然越过前高」还是「持续低位确认退还」
      const pd = st.pendingDrop;
      const costSinceDrop = Math.max(0, safeCost - pd.preDropCostUsd);
      const expectedSinceDrop = rate !== null ? costSinceDrop * rate : 0;
      const expectedOnTick = rate !== null ? rawDeltaCost * rate : 0;
      const jumpAboveTickSpend = deltaOfficial - expectedOnTick;
      const reboundFloor = pd.preDropUsedPct - Math.min(0.15, pd.dropPct * 0.35);
      const isReplicaRebound =
        deltaOfficial > 1e-3 &&
        jumpAboveTickSpend >= Math.max(QR_REFUND_EPSILON_PCT, pd.dropPct * 0.45) &&
        safeUsed >= reboundFloor;

      if (isReplicaRebound) {
        const excessAboveHighWater = safeUsed - (pd.preDropUsedPct + expectedSinceDrop);
        st.pendingDrop = null;
        st.lastBounceAtMs = nowMs;
        clearPendingCost();
        if (rate !== null && excessAboveHighWater >= QR_MIN_JUMP_EXCESS_PCT) {
          st.activeLeases.push({
            amountPct: excessAboveHighWater,
            remainingPct: excessAboveHighWater,
            createdAtMs: nowMs,
            lastTouchedMs: nowMs,
            sessionCount: Math.max(1, safeSess10m || 1),
          });
          if (st.activeLeases.length > QR_MAX_ACTIVE_LEASES) {
            st.activeLeases.splice(0, st.activeLeases.length - QR_MAX_ACTIVE_LEASES);
          }
          eventKind = 'lease';
        } else {
          eventKind = 'replica_flip';
        }
      } else if (deltaOfficial > 1e-3 && safeUsed >= pd.preDropUsedPct - 1e-3) {
        // 正常消耗已自然推高至回落前水位以上，立即解除残留观察窗，防止后续真实租约跳变被吞
        st.pendingDrop = null;
        clearPendingCost();
        eventKind = 'normal';
      } else {
        pd.lowSamples += 1;
        const sustainedLow =
          isIdleRefundReady ||
          (pd.lowSamples >= QR_REFUND_CONFIRM_MIN_SAMPLES &&
            nowMs - pd.droppedAtMs >= QR_REFUND_CONFIRM_WINDOW_MS);
        if (sustainedLow) {
          if (rawDeltaCost > 0 && deltaOfficial <= 1e-3) {
            st.pendingCostUsd = effectiveDeltaCost;
            st.pendingCostAtMs = nowMs;
            st.pendingCostSinceMs =
              pendingValid && st.pendingCostSinceMs > 0 ? st.pendingCostSinceMs : nowMs;
          }
          const effectiveDrop = Math.max(0, pd.preDropUsedPct + expectedSinceDrop - safeUsed);
          confirmRefund(effectiveDrop > 0 ? Math.min(pd.dropPct, effectiveDrop) : pd.dropPct, {
            keepPendingCost: deltaOfficial <= 1e-3 && st.pendingCostUsd > 0,
          });
        } else if (deltaOfficial > 1e-3) {
          clearPendingCost();
          eventKind = 'drop_pending';
        } else if (rawDeltaCost > 0) {
          st.pendingCostUsd = effectiveDeltaCost;
          st.pendingCostAtMs = nowMs;
          st.pendingCostSinceMs =
            pendingValid && st.pendingCostSinceMs > 0 ? st.pendingCostSinceMs : nowMs;
          eventKind = 'lag_pending';
        }
      }
    } else if (deltaOfficial > 1e-3) {
      // 4B. 官方已用比例上升：区分租约跳变、真实租约内消费及常规消耗
      const detectedWithRate = rate !== null && excessPct >= QR_MIN_JUMP_EXCESS_PCT;
      const detectedColdStart =
        rate === null &&
        deltaOfficial >= QR_COLD_START_JUMP_PCT &&
        effectiveDeltaCost <= QR_COLD_START_MAX_COST_USD;
      const shortfall = expectedDeltaPct - deltaOfficial;
      const isSignificantShortfall =
        st.activeLeases.length > 0 &&
        expectedDeltaPct > 0 &&
        shortfall >= Math.max(QR_CONSUME_MIN_SHORTFALL_PCT, expectedDeltaPct * QR_CONSUME_SHORTFALL_RATIO);

      if (detectedWithRate || detectedColdStart) {
        const leaseRemaining = detectedWithRate ? excessPct : deltaOfficial;
        st.activeLeases.push({
          amountPct: leaseRemaining,
          remainingPct: leaseRemaining,
          createdAtMs: nowMs,
          lastTouchedMs: nowMs,
          sessionCount: Math.max(1, safeSess10m || 1),
        });
        if (st.activeLeases.length > QR_MAX_ACTIVE_LEASES) {
          st.activeLeases.splice(0, st.activeLeases.length - QR_MAX_ACTIVE_LEASES);
        }
        eventKind = 'lease';
      } else if (isSignificantShortfall) {
        // 租约期内出现明显低于预期的官方增量：仅把显著缺口计入当前租约内消费
        qrConsumeLeasesFifo(st.activeLeases, shortfall);
        for (let i = 0; i < st.activeLeases.length; i += 1) {
          st.activeLeases[i].lastTouchedMs = nowMs;
        }
        eventKind = 'consume';
      } else {
        const outsideBounceCooldown =
          st.lastBounceAtMs === 0 || nowMs - st.lastBounceAtMs >= QR_RATE_BOUNCE_COOLDOWN_MS;
        if (
          st.activeLeases.length === 0 &&
          outsideBounceCooldown &&
          !pendingValid &&
          rawDeltaCost >= 0.04 &&
          deltaUnpriced === 0 &&
          deltaOfficial > 0.005 &&
          deltaOfficial < QR_MIN_JUMP_EXCESS_PCT
        ) {
          // 纯净未租约且无近期副本抖动的单步消耗：进入滚动中位数费率校准池；纯单模型步与纯单变体步同步校准各自费率
          qrRecordRateSample(st, deltaOfficial / rawDeltaCost);
          if (isPureSingleModelStep) {
            const mr = qrGetOrCreateModelRate(st, dominantModelKey, nowMs);
            qrRecordRateSample(mr, deltaOfficial / dominantModelDeltaUsd);
            mr.lastSeenMs = nowMs;
          }
          if (isPureSingleVariantStep) {
            const vr = qrGetOrCreateVariantRate(st, dominantVariantKey, nowMs);
            qrRecordRateSample(vr, deltaOfficial / dominantVariantDeltaUsd);
            vr.lastSeenMs = nowMs;
          }
        }
        eventKind = 'normal';
      }
      clearPendingCost();
    } else if (rawDeltaCost > 0) {
      // 4C. 官方已用比例持平但本地产生真实消耗：先缓冲短期记账延迟，跨过延迟窗仍持平再扣减租约
      const hasBufferedLeaseCost = st.pendingCostUsd > 0 && st.pendingCostSinceMs > 0;
      if (st.activeLeases.length > 0) {
        const accCost = rawDeltaCost + (hasBufferedLeaseCost ? st.pendingCostUsd : 0);
        const accModelCosts = { ...rawDeltaModelCosts };
        if (hasBufferedLeaseCost && st.pendingModelCostsUsd && typeof st.pendingModelCostsUsd === 'object') {
          for (const [mKey, pCost] of Object.entries(st.pendingModelCostsUsd)) {
            if (Number.isFinite(pCost) && pCost > 0) {
              accModelCosts[mKey] = (accModelCosts[mKey] || 0) + pCost;
            }
          }
        }
        const accVariantCosts = { ...rawDeltaVariantCosts };
        if (
          hasBufferedLeaseCost &&
          st.pendingVariantCostsUsd &&
          typeof st.pendingVariantCostsUsd === 'object'
        ) {
          for (const [vKey, pCost] of Object.entries(st.pendingVariantCostsUsd)) {
            if (Number.isFinite(pCost) && pCost > 0) {
              accVariantCosts[vKey] = (accVariantCosts[vKey] || 0) + pCost;
            }
          }
        }
        const sinceMs = hasBufferedLeaseCost ? st.pendingCostSinceMs : nowMs;
        if (nowMs - sinceMs >= QR_CONSUME_LAG_GRACE_MS) {
          const consumedPct = qrEstimateModelWeightedPct(st, accModelCosts, accCost, rate);
          expectedDeltaPct = consumedPct;
          excessPct = deltaOfficial - expectedDeltaPct;
          if (consumedPct > 0) {
            qrConsumeLeasesFifo(st.activeLeases, consumedPct);
          }
          for (let i = 0; i < st.activeLeases.length; i += 1) {
            st.activeLeases[i].lastTouchedMs = nowMs;
          }
          clearPendingCost();
          eventKind = 'consume';
        } else {
          st.pendingCostUsd = accCost;
          st.pendingCostAtMs = nowMs;
          st.pendingCostSinceMs = sinceMs;
          st.pendingModelCostsUsd = accModelCosts;
          st.pendingVariantCostsUsd = accVariantCosts;
          eventKind = 'lag_pending';
        }
      } else {
        // 尚未租约：暂存短时待配对成本，吸收 10~30s 记账延迟或小额步长累积
        st.pendingCostUsd = effectiveDeltaCost;
        st.pendingCostAtMs = nowMs;
        st.pendingCostSinceMs =
          pendingValid && st.pendingCostSinceMs > 0 ? st.pendingCostSinceMs : nowMs;
        st.pendingModelCostsUsd = effectiveDeltaModelCosts;
        st.pendingVariantCostsUsd = effectiveDeltaVariantCosts;
        eventKind = 'lag_pending';
      }
    } else if (
      st.activeLeases.length > 0 &&
      st.pendingCostUsd > 0 &&
      st.pendingCostSinceMs > 0 &&
      nowMs - st.pendingCostSinceMs >= QR_CONSUME_LAG_GRACE_MS
    ) {
      // 4C-2. 无新增花费但已跨过 25s 延迟观察窗且官方仍原地踏步：确认此前缓冲成本已在租约内消化
      const consumedPct = qrEstimateModelWeightedPct(
        st,
        st.pendingModelCostsUsd,
        st.pendingCostUsd,
        rate
      );
      expectedDeltaPct = consumedPct;
      excessPct = deltaOfficial - expectedDeltaPct;
      if (consumedPct > 0) {
        qrConsumeLeasesFifo(st.activeLeases, consumedPct);
      }
      for (let i = 0; i < st.activeLeases.length; i += 1) {
        st.activeLeases[i].lastTouchedMs = nowMs;
      }
      clearPendingCost();
      eventKind = 'consume';
    }

    const prevSettledTs = st.lastSettledTs || 0;
    st.lastQuotaTs = safeFetchTs;
    st.lastOfficialUsedPct = safeUsed;
    st.lastCycleCostUsd = safeCost;
    st.lastModelCostsUsd = safeModelCosts;
    st.lastVariantCostsUsd = safeVariantCosts;
    st.lastUnpricedCalls = safeUnpriced;

    // 4D. 仅将已剔除租约跳变与双副本抖动的干净结算增量（normal / consume / refund）写入配额效率账本
    if (
      recordLedger &&
      typeof onSettledDelta === 'function' &&
      (eventKind === 'normal' || eventKind === 'consume' || eventKind === 'refund')
    ) {
      const settledDeltaPct =
        eventKind === 'refund'
          ? -Math.max(0, Number(st.lastRefundPct) || 0)
          : eventKind === 'consume'
            ? Math.max(deltaOfficial, expectedDeltaPct)
            : Math.max(0, deltaOfficial);
      const settledCostUsd = eventKind === 'refund' ? 0 : effectiveDeltaCost;
      if (Math.abs(settledDeltaPct) > 1e-4 || settledCostUsd > 1e-4) {
        try {
          onSettledDelta({
            ts: nowMs,
            prevTs: prevSettledTs,
            endpointId: logEndpoint,
            accountScope: logAccountScope,
            pool: logPool,
            win: logWin,
            event: eventKind,
            netDeltaPct: settledDeltaPct,
            deltaCostUsd: settledCostUsd,
            variantCostsUsd:
              eventKind === 'refund'
                ? {}
                : Object.keys(effectiveDeltaVariantCosts).length > 0
                  ? effectiveDeltaVariantCosts
                  : effectiveDeltaModelCosts,
            modes: Array.isArray(recentModes) ? recentModes : [],
            cascadeIds: Array.isArray(recentCascadeIds) ? recentCascadeIds : [],
          });
        } catch {
          // 账本回调异常不影响主预占状态机
        }
      }
      st.lastSettledTs = nowMs;
    }

    // 5. 租约 TTL 超时兜底（租约本身超过 60 分钟无实质扣减或满 90 分钟自动清理）
    const beforePrune = st.activeLeases.length;
    qrPruneExpiredLeases(st, nowMs);
    if (beforePrune > st.activeLeases.length && eventKind === 'idle') {
      eventKind = 'expire';
    }

    const out = qrFormatOutput(st, safeUsed);
    if (eventKind !== 'idle') {
      recordLog(eventKind, {
        deltaOfficial,
        rawDeltaCost,
        expectedDeltaPct,
        excessPct,
        ...out,
      });
    }
    return out;
  }

  function updatePools({
    endpointId = 'local',
    accountScope = '',
    quotaPoolsMap = null,
    poolCycleStats = null,
    quotaFetchedAtMs = 0,
    nowMs = Date.now(),
  } = {}) {
    if (!(quotaPoolsMap instanceof Map) || quotaPoolsMap.size === 0) return;
    const normalizedAccountScope = String(accountScope || '').trim().toLowerCase();
    const scopePrefix = `${String(endpointId || 'local')}::${normalizedAccountScope}`;

    for (const [poolKey, poolObj] of quotaPoolsMap.entries()) {
      if (!poolObj || typeof poolObj !== 'object') continue;
      const pStats = poolCycleStats instanceof Map ? poolCycleStats.get(poolKey) : null;
      const recent10m = pStats?.recent10m || null;
      const poolLastActivityMs = Number(recent10m?.lastActivityMs) || 0;
      const activeSessionCount10m = Number(recent10m?.activeSessionCount) || 0;
      const recent10mCostUsd = Number(recent10m?.costUsd) || 0;

      const key5h = `${scopePrefix}::${poolKey}::5h`;
      const used5hExact = poolObj.has5h ? qrResolveExactUsedPct(poolObj, '5h') : null;
      const res5h =
        used5hExact !== null
          ? observeBucket({
              bucketKey: key5h,
              poolKey,
              win: '5h',
              endpointId,
              accountScope: normalizedAccountScope,
              officialUsedPct: used5hExact,
              resetTimeMs: parseIsoMs(poolObj.resetTime),
              quotaFetchedAtMs,
              cycleCostUsd: pStats?.exactCost5hUsd ?? pStats?.cycle5h?.costUsd ?? 0,
              modelCostsUsd: pStats?.modelCosts5h || null,
              variantCostsUsd: pStats?.variantCosts5h || null,
              unpricedCalls: pStats?.cycle5h?.unpricedCalls || 0,
              poolLastActivityMs,
              activeSessionCount10m,
              recent10mCostUsd,
              recentModes: recent10m?.modes || [],
              recentCascadeIds: recent10m?.cascadeIds || [],
              recordLedger: true,
              nowMs,
            })
          : { reservedPct: 0, reservedLeaseCount: 0, reservedExpiresAtMs: null };

      const keyWk = `${scopePrefix}::${poolKey}::weekly`;
      const usedWkExact = poolObj.hasWeekly ? qrResolveExactUsedPct(poolObj, 'weekly') : null;
      const resWk =
        usedWkExact !== null
          ? observeBucket({
              bucketKey: keyWk,
              poolKey,
              win: 'weekly',
              endpointId,
              accountScope: normalizedAccountScope,
              officialUsedPct: usedWkExact,
              resetTimeMs: parseIsoMs(poolObj.weeklyResetTime),
              quotaFetchedAtMs,
              cycleCostUsd: pStats?.exactCostWeeklyUsd ?? pStats?.cycleWeekly?.costUsd ?? 0,
              modelCostsUsd: pStats?.modelCostsWeekly || null,
              variantCostsUsd: pStats?.variantCostsWeekly || null,
              unpricedCalls: pStats?.cycleWeekly?.unpricedCalls || 0,
              poolLastActivityMs,
              activeSessionCount10m,
              recent10mCostUsd,
              recentModes: recent10m?.modes || [],
              recentCascadeIds: recent10m?.cascadeIds || [],
              recordLedger: !poolObj.has5h,
              nowMs,
            })
          : { reservedPct: 0, reservedLeaseCount: 0, reservedExpiresAtMs: null };

      poolObj.reservedPct = res5h.reservedPct;
      poolObj.reservedLeaseCount = res5h.reservedLeaseCount;
      poolObj.reservedExpiresAtMs = res5h.reservedExpiresAtMs;
      poolObj.weeklyReservedPct = resWk.reservedPct;
      poolObj.weeklyReservedLeaseCount = resWk.reservedLeaseCount;
      poolObj.weeklyReservedExpiresAtMs = resWk.reservedExpiresAtMs;
      poolObj.rateEstimate = qrBuildPoolRateEstimate(buckets.get(key5h) || null, buckets.get(keyWk) || null);
    }
  }

  function getLogSnapshot() {
    ensureHydrated();
    const bucketSummaries = [];
    for (const [key, st] of buckets.entries()) {
      const parts = key.split('::');
      const usedPct = st.lastOfficialUsedPct ?? 0;
      const out = qrFormatOutput(st, usedPct);
      const byModel = {};
      for (const [mKey, mr] of Object.entries(st.modelRates || {})) {
        if (!mr || mr.ratePctPerUsd === null) continue;
        byModel[mKey] = {
          ratePctPerUsd: +mr.ratePctPerUsd.toFixed(4),
          eqFullUsd: +(100 / mr.ratePctPerUsd).toFixed(1),
          samples: mr.rateSamples,
        };
      }
      bucketSummaries.push({
        pool: parts[2] || key,
        win: parts[3] || '',
        usedPct: +usedPct.toFixed(3),
        cycleCostUsd: +Number(st.lastCycleCostUsd || 0).toFixed(4),
        ratePctPerUsd: st.ratePctPerUsd !== null ? +st.ratePctPerUsd.toFixed(4) : null,
        rateSamples: st.rateSamples,
        reservedPct: out.reservedPct,
        leases: out.reservedLeaseCount,
        ...(Object.keys(byModel).length > 0 ? { byModel } : {}),
      });
    }
    return {
      generatedAt: new Date().toISOString(),
      count: eventLog.length,
      maxEntries: QR_MAX_EVENT_LOG,
      buckets: bucketSummaries,
      events: eventLog.slice(),
    };
  }

  function getCalibratedRateMap(endpointId = 'local', accountScope = '') {
    ensureHydrated();
    const normEp = String(endpointId || 'local').trim() || 'local';
    const normScope = String(accountScope || '').trim().toLowerCase();
    const targetPrefix = `${normEp}::${normScope}::`;
    const fallbackPrefix = `${normEp}::::`;

    const matchedByPool = new Map();
    const collectFromPrefix = (prefix) => {
      for (const [key, st] of buckets.entries()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const sep = rest.lastIndexOf('::');
        if (sep <= 0) continue;
        const pool = rest.slice(0, sep);
        const win = rest.slice(sep + 2);
        if (win !== '5h' && win !== 'weekly') continue;
        let pair = matchedByPool.get(pool);
        if (!pair) {
          pair = { b5h: null, bWk: null };
          matchedByPool.set(pool, pair);
        }
        if (win === '5h') pair.b5h = st;
        else pair.bWk = st;
      }
    };

    collectFromPrefix(targetPrefix);
    if (matchedByPool.size === 0 && normScope) {
      collectFromPrefix(fallbackPrefix);
    }
    if (matchedByPool.size === 0 && !normScope) {
      // 冷启动尚未获知 accountScope 时，回退匹配该端点下任意已校准账号作用域
      const epPrefix = `${normEp}::`;
      let bestScope = '';
      let bestTs = -1;
      for (const [key, st] of buckets.entries()) {
        if (!key.startsWith(epPrefix)) continue;
        const rest = key.slice(epPrefix.length);
        const sep = rest.indexOf('::');
        if (sep <= 0) continue;
        const candScope = rest.slice(0, sep);
        const ts = Number(st?.lastQuotaTs || 0);
        if (ts > bestTs) {
          bestTs = ts;
          bestScope = candScope;
        }
      }
      if (bestScope) {
        collectFromPrefix(`${normEp}::${bestScope}::`);
      }
    }

    const extractRateDict = (rawMap) => {
      const out = {};
      if (!rawMap || typeof rawMap !== 'object') return out;
      for (const [k, item] of Object.entries(rawMap)) {
        if (!item || !Number.isFinite(item.ratePctPerUsd) || item.ratePctPerUsd <= 0) continue;
        out[k] = {
          ratePctPerUsd: +item.ratePctPerUsd.toFixed(4),
          samples: Number(item.rateSamples) || 0,
        };
      }
      return out;
    };

    const pools = {};
    for (const [pool, pair] of matchedByPool.entries()) {
      const st5h = pair.b5h;
      const stWk = pair.bWk;
      const rate5h =
        st5h && Number.isFinite(st5h.ratePctPerUsd) && st5h.ratePctPerUsd > 0
          ? +st5h.ratePctPerUsd.toFixed(4)
          : null;
      const rateWk =
        stWk && Number.isFinite(stWk.ratePctPerUsd) && stWk.ratePctPerUsd > 0
          ? +stWk.ratePctPerUsd.toFixed(4)
          : null;
      pools[pool] = {
        rate5hPctPerUsd: rate5h,
        rateWeeklyPctPerUsd: rateWk,
        samples5h: st5h?.rateSamples || 0,
        samplesWeekly: stWk?.rateSamples || 0,
        modelRates5h: extractRateDict(st5h?.modelRates),
        modelRatesWeekly: extractRateDict(stWk?.modelRates),
        variantRates5h: extractRateDict(st5h?.variantRates),
        variantRatesWeekly: extractRateDict(stWk?.variantRates),
        isWeeklyOnly: !st5h && Boolean(stWk),
      };
    }
    return { endpointId: normEp, accountScope: normScope, pools };
  }

  function reset() {
    buckets.clear();
    eventLog.length = 0;
    lastPersistMs = 0;
    hydrated = true;
  }

  return {
    observeBucket,
    updatePools,
    getLogSnapshot,
    getCalibratedRateMap,
    reset,
    _buckets: buckets,
  };
}

function qrIsTestRuntime() {
  return (
    lsRuntimeEndpoint?.addr === 'test.invalid' ||
    String(process?.env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid'
  );
}

const defaultQuotaReservationTracker = createQuotaReservationTracker({
  loadState: () => {
    if (qrIsTestRuntime()) return null;
    return loadJson(QUOTA_RESERVATION_STATE_FILE, null);
  },
  saveState: (payload) => {
    if (qrIsTestRuntime()) return;
    saveJson(QUOTA_RESERVATION_STATE_FILE, payload);
  },
  onSettledDelta: (entry) => {
    if (qrIsTestRuntime()) return;
    recordQuotaLedgerDelta(entry);
  },
});

/**
 * 使用全局默认追踪器为 `quotaPoolsMap` 中的所有配额池刷新 5h 及周限的实验性预占估算字段。
 */
export function updatePoolQuotaReservationEstimates(params) {
  return defaultQuotaReservationTracker.updatePools(params);
}

/**
 * 获取当前内存中的配额预占观测日志快照（供「其他 → 试验性功能」复制到剪贴板）。
 */
export function getQuotaReservationLogSnapshot() {
  return defaultQuotaReservationTracker.getLogSnapshot();
}

/**
 * 读取指定端点与账号下已校准的 5h（及周限回退）配额消耗费率映射表（只读，供效率分析引擎使用）。
 */
export function getCalibratedRateMap(endpointId = 'local', accountScope = '') {
  return defaultQuotaReservationTracker.getCalibratedRateMap(endpointId, accountScope);
}

/**
 * 清空全局默认配额预占状态（供测试隔离使用）。
 */
export function resetQuotaReservationState() {
  defaultQuotaReservationTracker.reset();
}
