/**
 * @fileoverview 零手动输入配额效率与策略对比分析引擎（`quota-efficiency.mjs`）。
 *
 * 以 5h 配额桶为核心粒度（周限专属池自动平滑回退并显式标记），基于自动采集的步骤遥测与持久化 5h 账本，
 * 输出：
 * 1. `summary`：区间综合效率分（0–100）、4 维子分、趋势变化值、5h 浪费构成与数据口径标记；
 * 2. `trend`：单线效率时间序列（空闲时段留空以虚线桥接，不归零），附带每时段主导策略与首要浪费原因；
 * 3. `cohorts`：按 `byModel` / `byThinking` / `byMode` / `byHygiene` / `byCombo` 五种视角自动对比各策略的真实效率。
 */

import {
  annotateCacheBreaks,
  extractThinkingLevelFromLabel,
  inferThinkingLevelFromTokens,
  normalizeThinkingLevel,
  parseIsoMs,
} from '../trajectory-metrics.mjs';
import { getEndpointCacheStore } from './endpoint-registry.mjs';
import { loadExternalDeepStatsCache } from './local-scanner.mjs';
import {
  computeStepCost,
  createStepModelResolver,
  getBaseModelLabel,
  isArgonModelIdentifier,
  isCarbonModelIdentifier,
} from './model-pricing.mjs';
import { getQuotaLedgerEntries, reconcileStepsWithLedger } from './quota-ledger.mjs';
import { getCalibratedRateMap } from './quota-reservation.mjs';
import { normalizeWorkspaceBucket } from './usage-aggregator.mjs';

const EPSILON_QUOTA = 1e-4;
const ROLLING_BASELINE_DAYS = 30;
const HANDOFF_GAP_MAX_MS = 6 * 60 * 1000;
const STATIC_CONTEXT_LEAN_BASELINE = 15_000;
const DEEP_CONTEXT_RATIO_THRESHOLD = 0.65;
const DEEP_CONTEXT_ABS_THRESHOLD = 120_000;
const MAX_COMPARISON_CONVERSATIONS = 12;

export function normalizeConversationIdsList(rawIds) {
  const parts = Array.isArray(rawIds)
    ? rawIds
    : typeof rawIds === 'string'
      ? rawIds.split(',')
      : [];
  const seen = new Set();
  const out = [];
  for (let i = 0; i < parts.length; i += 1) {
    const clean = String(parts[i] || '').trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_COMPARISON_CONVERSATIONS) break;
  }
  return out;
}

export function normalizeProjectKeysList(rawKeys) {
  let parts = [];
  if (Array.isArray(rawKeys)) {
    parts = rawKeys;
  } else if (typeof rawKeys === 'string') {
    const trimmed = rawKeys.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) parts = parsed;
      } catch {
        parts = trimmed.split(',');
      }
    } else if (trimmed) {
      parts = trimmed.split(',');
    }
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < parts.length; i += 1) {
    let clean = String(parts[i] || '').trim().toLowerCase();
    if (clean.startsWith('project:')) clean = clean.slice('project:'.length).trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_COMPARISON_CONVERSATIONS) break;
  }
  return out;
}

function formatTurnClockLabel(ms) {
  if (!(Number(ms) > 0)) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatProjectDateLabel(ms, includeYear = false) {
  if (!(Number(ms) > 0)) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const m = d.getMonth() + 1;
  const day = String(d.getDate()).padStart(2, '0');
  return includeYear ? `${d.getFullYear()}/${m}/${day}` : `${m}/${day}`;
}

function formatProjectHourLabel(ms) {
  if (!(Number(ms) > 0)) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const m = d.getMonth() + 1;
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  return `${m}/${day} ${hh}:00`;
}

export const THINKING_LEVEL_LABELS = Object.freeze({
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
});

export const MODE_LABELS = Object.freeze({
  single: 'Single',
  orchestrator: 'Orchestrator',
  subagent: 'Subagent',
  swarm: 'Swarm',
});

export const HYGIENE_LABELS = Object.freeze({
  handoff_sprint: 'Handoff Sprint',
  lean_short: 'Lean Thread',
  deep_uncompacted: 'Deep Context',
  long_compacted: 'Long Compacted',
});

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function safeTok(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function round1(val) {
  return Number.isFinite(val) ? Math.round(val * 10) / 10 : 0;
}

function round2(val) {
  return Number.isFinite(val) ? Math.round(val * 100) / 100 : 0;
}

function computeMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = values
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function normalizeOwnerAccount(val) {
  return typeof val === 'string' ? val.trim().toLowerCase() : '';
}

function resolveStartOfTodayMs(nowMs) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function resolveStartOfWeekMs(nowMs) {
  const d = new Date(nowMs);
  const day = d.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * 解析效率查询时间窗口（与 ConsumptionView 现有范围选项完全对齐）。
 */
export function resolveEfficiencyTimeWindow({
  range = 'cycle',
  customStartMs = 0,
  customEndMs = 0,
  cycleStartMs = 0,
  nowMs = Date.now(),
} = {}) {
  const key = String(range || 'cycle').trim().toLowerCase();
  const safeNow = Number(nowMs) > 0 ? Number(nowMs) : Date.now();
  if (key === 'today') {
    return { key: 'today', startMs: resolveStartOfTodayMs(safeNow), endMs: safeNow };
  }
  if (key === '24h') {
    return { key: '24h', startMs: safeNow - 24 * 3600 * 1000, endMs: safeNow };
  }
  if (key === '5h') {
    return { key: '5h', startMs: safeNow - 5 * 3600 * 1000, endMs: safeNow };
  }
  if (key === '7d' || key === 'week') {
    return { key: '7d', startMs: safeNow - 7 * 24 * 3600 * 1000, endMs: safeNow };
  }
  if (key === '14d') {
    return { key: '14d', startMs: safeNow - 14 * 24 * 3600 * 1000, endMs: safeNow };
  }
  if (key === '30d') {
    return { key: '30d', startMs: safeNow - 30 * 24 * 3600 * 1000, endMs: safeNow };
  }
  if (key === 'all') {
    return { key: 'all', startMs: 0, endMs: safeNow };
  }
  if (key === 'custom') {
    const s = Number(customStartMs) > 0 ? Number(customStartMs) : safeNow - 7 * 24 * 3600 * 1000;
    const e = Number(customEndMs) > s ? Number(customEndMs) : safeNow;
    return { key: 'custom', startMs: s, endMs: e };
  }
  // 默认 'cycle'
  const cycStart =
    Number(cycleStartMs) > 0 && Number(cycleStartMs) < safeNow
      ? Number(cycleStartMs)
      : resolveStartOfWeekMs(safeNow);
  return { key: 'cycle', startMs: cycStart, endMs: safeNow };
}

/**
 * 收集端点缓存与外部深层统计缓存中的所有去重会话（保留子代理 / Swarm / 工作区元数据）。
 */
export function collectEfficiencyConversations(endpoint = null) {
  const isRemote = Boolean(endpoint && endpoint.isRemote);
  const cacheStore = getEndpointCacheStore(endpoint);
  const externalConvos = isRemote ? new Map() : loadExternalDeepStatsCache();

  const liveByLower = new Map();
  for (const [rawId, entry] of cacheStore.listCachedTrajectoryEntries()) {
    const cidLower = String(rawId || '').toLowerCase();
    if (!cidLower || !entry || typeof entry !== 'object') continue;
    const prev = liveByLower.get(cidLower);
    if (!prev || (entry.steps?.length || 0) > (prev.steps?.length || 0)) {
      liveByLower.set(cidLower, entry);
    }
  }

  const externalByCid = new Map();
  for (const ext of externalConvos.values()) {
    const extCidLower = String(ext?.cascadeId || '').toLowerCase();
    if (!extCidLower) continue;
    const prevExt = externalByCid.get(extCidLower);
    if (!prevExt || (ext.steps?.length || 0) > (prevExt.steps?.length || 0)) {
      externalByCid.set(extCidLower, ext);
    }
  }

  const out = [];
  for (const [cidLower, entry] of liveByLower.entries()) {
    const extMatch = externalByCid.get(cidLower);
    if (extMatch && (extMatch.steps?.length || 0) > (entry?.steps?.length || 0)) {
      continue;
    }
    const rawRoot = String(entry?.rootConversationId || '').trim().toLowerCase();
    const rawParent = String(entry?.parentConversationId || '').trim().toLowerCase();
    const rootId =
      rawRoot && rawRoot !== cidLower
        ? rawRoot
        : rawParent && rawParent !== cidLower
          ? rawParent
          : cidLower;
    const rootEntry = liveByLower.get(rootId);
    out.push({
      cascadeId: cidLower,
      rootConversationId: rootId,
      parentConversationId: rawParent || '',
      title: String(rootEntry?.title || entry?.title || extMatch?.title || '').trim(),
      workspaceUri: String(
        rootEntry?.workspaceUri || entry?.workspaceUri || extMatch?.workspaceUri || ''
      ).trim(),
      appSource: isRemote ? 'ssh' : entry?.appSource || 'standalone',
      accountName: entry?.accountName || extMatch?.accountName || '',
      isSubagent: Boolean(entry?.isSubagent || (rawRoot && rawRoot !== cidLower) || (rawParent && rawParent !== cidLower)),
      isSwarm: Boolean(entry?.isSwarm || entry?.swarmRole || rootEntry?.isSwarm || rootEntry?.swarmRole),
      swarmRole: entry?.swarmRole || rootEntry?.swarmRole || null,
      subagentRefs: Array.isArray(entry?.subagentRefs) ? entry.subagentRefs : [],
      steps: Array.isArray(entry?.steps) ? entry.steps : [],
    });
  }

  for (const [extCidLower, ext] of externalByCid.entries()) {
    const liveEntry = liveByLower.get(extCidLower);
    if (liveEntry && (liveEntry.steps?.length || 0) >= (ext.steps?.length || 0)) {
      continue;
    }
    out.push({
      cascadeId: extCidLower,
      rootConversationId: extCidLower,
      parentConversationId: '',
      title: String(ext.title || liveEntry?.title || '').trim(),
      workspaceUri: String(ext.workspaceUri || liveEntry?.workspaceUri || '').trim(),
      appSource: ext.appSource || 'ide',
      accountName: ext.accountName || liveEntry?.accountName || '',
      isSubagent: Boolean(ext.isSubagent),
      isSwarm: Boolean(ext.isSwarm || ext.swarmRole),
      swarmRole: ext.swarmRole || null,
      subagentRefs: [],
      steps: Array.isArray(ext.steps) ? ext.steps : [],
    });
  }

  return out;
}

let cachedDefaultStepModelResolver = null;
function defaultResolveStepModel(st) {
  if (!cachedDefaultStepModelResolver) {
    cachedDefaultStepModelResolver = createStepModelResolver(new Map());
  }
  return cachedDefaultStepModelResolver(st);
}

function resolveStepPoolKey(st, mInfo, hasDedicatedCarbonPool, hasDedicatedArgonPool) {
  const ids = [
    st?.modelKey,
    st?.responseModel,
    mInfo?.modelId,
    mInfo?.label,
    st?.modelDisplayName,
  ];
  if (hasDedicatedCarbonPool && isCarbonModelIdentifier(...ids)) return 'Carbon';
  if (hasDedicatedArgonPool && isArgonModelIdentifier(...ids)) return 'Argon';
  if (mInfo?.family === 'Gemini') return 'Gemini';
  return 'Claude & GPT';
}

function resolveStepStatus(st) {
  const s = String(st?.stepStatus || '').trim().toLowerCase();
  if (s === 'canceled' || s === 'error' || s === 'interrupted' || s === 'done') return s;
  const r = String(st?.speedReason || '').trim().toLowerCase();
  if (r === 'canceled' || r === 'error' || r === 'interrupted') return r;
  return 'done';
}

function resolveStepToolProfile(st) {
  const tp = st?.toolProfile;
  if (tp && typeof tp === 'object') {
    const total = Math.max(0, Math.floor(Number(tp.total) || 0));
    const edit = Math.max(0, Math.floor(Number(tp.edit) || 0));
    const read = Math.max(0, Math.floor(Number(tp.read) || 0));
    const exec = Math.max(0, Math.floor(Number(tp.exec) || 0));
    const delegate = Math.max(0, Math.floor(Number(tp.delegate) || 0));
    const mcp = Math.max(0, Math.floor(Number(tp.mcp) || 0));
    const failed = Math.min(total || Math.max(0, Math.floor(Number(tp.failed) || 0)), Math.max(0, Math.floor(Number(tp.failed) || 0)));
    return { total, edit, read, exec, delegate, mcp, failed };
  }
  if (st?.hasToolCalls) {
    return { total: 1, edit: 0, read: 0, exec: 0, delegate: 0, mcp: 0, failed: 0 };
  }
  return { total: 0, edit: 0, read: 0, exec: 0, delegate: 0, mcp: 0, failed: 0 };
}

function createSliceAccumulator() {
  return {
    calls: 0,
    cleanCalls: 0,
    turns: 0,
    cleanCompletedTurns: 0,
    sessions: new Set(),
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    responseTokens: 0,
    cleanResponseTokens: 0,
    contextTokensSum: 0,
    contextSamples: 0,
    costUsd: 0,
    quotaPct: 0,
    quota5hObservedPct: 0,
    quota5hCalibratedPct: 0,
    quotaWeeklyObservedPct: 0,
    quotaWeeklyCalibratedPct: 0,
    quotaUsdEstPct: 0,
    weeklyOnlyQuotaPct: 0,
    workUnits: 0,
    cacheBreakWastePct: 0,
    compactionWastePct: 0,
    deepContextDragPct: 0,
    excessStaticWastePct: 0,
    abortWastePct: 0,
    anomalyWastePct: 0,
    totalWastePct: 0,
    canceledOrErrQuotaPct: 0,
    anomalyQuotaPct: 0,
    totalTools: 0,
    cleanEditTools: 0,
    cleanOtherTools: 0,
    failedTools: 0,
    compactionCount: 0,
    cacheBreakCount: 0,
    cacheBreakCauses: {},
    abortStepCount: 0,
    anomalyStepCount: 0,
    strategyQuotaWeights: new Map(),
    wasteCauseCounts: {},
    wasteCauseQuota: {},
  };
}

function addWasteCause(acc, causeKey, quotaAmt, incCount = 1) {
  if (!(quotaAmt > 0)) return;
  acc.wasteCauseQuota[causeKey] = (acc.wasteCauseQuota[causeKey] || 0) + quotaAmt;
  if (incCount > 0) {
    acc.wasteCauseCounts[causeKey] = (acc.wasteCauseCounts[causeKey] || 0) + incCount;
  }
}

function accumulateStepIntoSlice(acc, rec) {
  acc.calls += 1;
  acc.sessions.add(rec.rootSessionId);
  acc.inputTokens += rec.inputTokens;
  acc.cacheReadTokens += rec.cacheReadTokens;
  acc.outputTokens += rec.outputTokens;
  acc.thinkingTokens += rec.thinkingTokens;
  acc.responseTokens += rec.responseTokens;
  acc.costUsd += rec.costUsd;

  if (rec.contextTokens > 0 && !rec.isCompactionStep) {
    acc.contextTokensSum += rec.contextTokens;
    acc.contextSamples += 1;
  }
  if (rec.isTurnStart) {
    acc.turns += 1;
  }
  if (rec.isCleanTurnEnd) {
    acc.cleanCompletedTurns += 1;
  }

  const q = rec.quotaPct;
  acc.quotaPct += q;
  if (rec.quotaBasis === '5h_observed') acc.quota5hObservedPct += q;
  else if (rec.quotaBasis === '5h_calibrated') acc.quota5hCalibratedPct += q;
  else if (rec.quotaBasis === 'weekly_observed') acc.quotaWeeklyObservedPct += q;
  else if (rec.quotaBasis === 'weekly_calibrated') acc.quotaWeeklyCalibratedPct += q;
  else acc.quotaUsdEstPct += q;
  if (rec.isWeeklyOnlyPool) acc.weeklyOnlyQuotaPct += q;

  acc.workUnits += rec.workUnits;
  acc.cleanResponseTokens += rec.cleanResponseTokens;
  if (rec.isCleanStep) acc.cleanCalls += 1;

  acc.totalTools += rec.toolProfile.total;
  acc.cleanEditTools += rec.cleanEditTools;
  acc.cleanOtherTools += rec.cleanOtherTools;
  acc.failedTools += rec.toolProfile.failed;

  acc.cacheBreakWastePct += rec.cacheBreakWastePct;
  acc.compactionWastePct += rec.compactionWastePct;
  acc.deepContextDragPct += rec.deepContextDragPct;
  acc.excessStaticWastePct += rec.excessStaticWastePct;
  acc.abortWastePct += rec.abortWastePct;
  acc.anomalyWastePct += rec.anomalyWastePct;
  acc.totalWastePct += rec.totalWastePct;

  if (rec.stepStatus !== 'done') {
    acc.abortStepCount += 1;
    acc.canceledOrErrQuotaPct += q;
    addWasteCause(acc, rec.stepStatus === 'canceled' ? 'canceled_turn' : 'step_error', rec.abortWastePct, 1);
  }
  if (rec.hasAnomaly) {
    acc.anomalyStepCount += 1;
    acc.anomalyQuotaPct += q;
    addWasteCause(acc, 'anomaly_retry', rec.anomalyWastePct, 1);
  }
  if (rec.isCompactionStep) {
    acc.compactionCount += 1;
    addWasteCause(acc, 'compaction', rec.compactionWastePct, 1);
  }
  if (rec.cacheBreak?.isBreak) {
    acc.cacheBreakCount += 1;
    const cbCause = rec.cacheBreak.cause || 'context_churn';
    acc.cacheBreakCauses[cbCause] = (acc.cacheBreakCauses[cbCause] || 0) + 1;
    addWasteCause(acc, `cache_break_${cbCause}`, rec.cacheBreakWastePct, 1);
  }
  if (rec.deepContextDragPct > 0) {
    addWasteCause(acc, 'deep_context', rec.deepContextDragPct, 1);
  }
  if (rec.excessStaticWastePct > 0) {
    addWasteCause(acc, 'static_overhead', rec.excessStaticWastePct, 1);
  }
  if (rec.toolProfile.failed > 0) {
    addWasteCause(acc, 'tool_failed', Math.max(q * 0.15, 1e-4), rec.toolProfile.failed);
  }

  const stratKey = rec.comboKey;
  const prevStrat = acc.strategyQuotaWeights.get(stratKey);
  if (prevStrat) {
    prevStrat.weight += Math.max(q, rec.costUsd, 1e-4);
    prevStrat.calls += 1;
  } else {
    acc.strategyQuotaWeights.set(stratKey, {
      weight: Math.max(q, rec.costUsd, 1e-4),
      calls: 1,
      model: rec.modelBaseLabel,
      thinkingLevel: rec.thinkingLevel,
      mode: rec.mode,
      label: rec.comboLabel,
    });
  }
}

function resolveDataBasis(acc) {
  const total = acc.quotaPct;
  if (!(total > 0)) return 'empty';
  if (acc.quota5hObservedPct >= total * 0.4) return '5h_observed';
  if (acc.quota5hObservedPct + acc.quota5hCalibratedPct >= total * 0.5) {
    return acc.quota5hObservedPct > 0 ? '5h_mixed' : '5h_calibrated';
  }
  if (acc.quotaWeeklyObservedPct >= total * 0.4) return 'weekly_observed';
  if (acc.quotaWeeklyObservedPct + acc.quotaWeeklyCalibratedPct >= total * 0.5) {
    return 'weekly_calibrated';
  }
  return 'api_usd_est';
}

function resolveTopWasteCause(acc) {
  let bestKey = '';
  let bestQuota = 0;
  for (const [k, q] of Object.entries(acc.wasteCauseQuota)) {
    if (q > bestQuota) {
      bestQuota = q;
      bestKey = k;
    }
  }
  if (!bestKey || !(acc.quotaPct > 0)) return null;
  const sharePct = round1((bestQuota / acc.quotaPct) * 100);
  if (sharePct < 0.5) return null;
  return {
    key: bestKey,
    count: acc.wasteCauseCounts[bestKey] || 1,
    pct: sharePct,
  };
}

function finalizeSliceMetrics(acc, medianYield) {
  if (acc.calls === 0) {
    return {
      calls: 0,
      turns: 0,
      sessions: 0,
      score: null,
      subScores: { yield: null, cache: null, hygiene: null, clean: null },
      quotaPct: 0,
      quotaBasis: 'empty',
      isWeeklyOnlyPool: false,
      turnsPer1Pct5h: null,
      pct5hPerTurn: null,
      wastePct: null,
      cacheHitPct: 0,
      avgContextTokens: 0,
      abortErrorPct: 0,
      compactionCount: 0,
      cacheBreakCount: 0,
      costUsd: 0,
      wasteBreakdown: {
        productivePct: 100,
        cachePct: 0,
        contextPct: 0,
        abortErrPct: 0,
      },
      dominantStrategy: null,
      topWasteCause: null,
    };
  }

  const denomQuota = Math.max(acc.quotaPct, EPSILON_QUOTA);
  const promptTotal = acc.inputTokens + acc.cacheReadTokens;
  const cacheHitPct = promptTotal > 0 ? (acc.cacheReadTokens / promptTotal) * 100 : 100;

  // 1. S_yield (35%)
  let sYield = 50;
  if (acc.workUnits <= 0) {
    sYield = 0;
  } else if (acc.quotaPct > EPSILON_QUOTA && medianYield && medianYield > 0) {
    const actualYield = acc.workUnits / denomQuota;
    sYield = clamp(50 + 35 * Math.log2(actualYield / medianYield), 0, 100);
  }

  // 2. S_cache (25%)
  const cacheBreakShare = acc.cacheBreakWastePct / denomQuota;
  const sCache = clamp(cacheHitPct - 100 * cacheBreakShare * 1.5, 0, 100);

  // 3. S_hygiene (20%)
  const hygieneDragShare =
    (acc.compactionWastePct + acc.deepContextDragPct + acc.excessStaticWastePct) / denomQuota;
  const sHygiene = clamp(100 - 100 * hygieneDragShare, 0, 100);

  // 4. S_clean (20%)
  const abortPenalty = 100 * (acc.canceledOrErrQuotaPct / denomQuota) * 1.5;
  const churnPenalty =
    100 * (acc.anomalyQuotaPct / denomQuota) +
    35 * (acc.failedTools / Math.max(acc.totalTools, 1));
  const thinkShare =
    acc.thinkingTokens / Math.max(1, acc.thinkingTokens + acc.responseTokens);
  const thinkRunawayPenalty = Math.max(0, (thinkShare - 0.6) * 65);
  const sClean = clamp(100 - abortPenalty - churnPenalty - thinkRunawayPenalty, 0, 100);

  const score = Math.round(
    0.35 * sYield + 0.25 * sCache + 0.2 * sHygiene + 0.2 * sClean
  );

  const effectiveTurns = Math.max(acc.turns, acc.cleanCompletedTurns, acc.calls > 0 ? 1 : 0);
  const turnsPer1Pct5h =
    acc.quotaPct > EPSILON_QUOTA ? round2(effectiveTurns / acc.quotaPct) : null;
  const pct5hPerTurn =
    effectiveTurns > 0 && acc.quotaPct > 0 ? round2(acc.quotaPct / effectiveTurns) : 0;

  const rawCacheW = acc.cacheBreakWastePct;
  const rawCtxW = acc.compactionWastePct + acc.deepContextDragPct + acc.excessStaticWastePct;
  const rawErrW = acc.abortWastePct + acc.anomalyWastePct;
  const rawWasteSum = rawCacheW + rawCtxW + rawErrW;
  const clampedTotalWaste = Math.min(acc.quotaPct, acc.totalWastePct);
  const wastePct = round1((clampedTotalWaste / denomQuota) * 100);

  let cachePct = 0;
  let contextPct = 0;
  let abortErrPct = 0;
  if (rawWasteSum > 0 && wastePct > 0) {
    const scale = wastePct / ((rawWasteSum / denomQuota) * 100);
    cachePct = round1((rawCacheW / denomQuota) * 100 * scale);
    contextPct = round1((rawCtxW / denomQuota) * 100 * scale);
    abortErrPct = round1(Math.max(0, wastePct - cachePct - contextPct));
  }
  const productivePct = round1(Math.max(0, 100 - cachePct - contextPct - abortErrPct));

  let dominantStrategy = null;
  let bestWeight = -1;
  for (const cand of acc.strategyQuotaWeights.values()) {
    if (cand.weight > bestWeight) {
      bestWeight = cand.weight;
      dominantStrategy = {
        model: cand.model,
        thinkingLevel: cand.thinkingLevel,
        mode: cand.mode,
        label: cand.label,
      };
    }
  }

  const avgContextTokens =
    acc.contextSamples > 0 ? Math.round(acc.contextTokensSum / acc.contextSamples) : 0;
  const abortErrorPct = round1(
    ((acc.abortStepCount + acc.anomalyStepCount) / Math.max(1, acc.calls)) * 100
  );

  const quotaBasis = resolveDataBasis(acc);
  const isWeeklyOnlyPool =
    acc.weeklyOnlyQuotaPct > 0 && acc.weeklyOnlyQuotaPct >= acc.quotaPct * 0.5;

  return {
    calls: acc.calls,
    turns: effectiveTurns,
    sessions: acc.sessions.size,
    score,
    subScores: {
      yield: Math.round(sYield),
      cache: Math.round(sCache),
      hygiene: Math.round(sHygiene),
      clean: Math.round(sClean),
    },
    quotaPct: round2(acc.quotaPct),
    quotaBasis,
    isWeeklyOnlyPool,
    turnsPer1Pct5h,
    pct5hPerTurn,
    wastePct,
    cacheHitPct: round1(cacheHitPct),
    avgContextTokens,
    abortErrorPct,
    compactionCount: acc.compactionCount,
    cacheBreakCount: acc.cacheBreakCount,
    costUsd: round2(acc.costUsd),
    wasteBreakdown: {
      productivePct,
      cachePct,
      contextPct,
      abortErrPct,
    },
    dominantStrategy,
    topWasteCause: resolveTopWasteCause(acc),
  };
}

function buildTrendSlots(windowKey, startMs, endMs, earliestStepMs, latestStepMs, nowMs) {
  let effStart = startMs;
  let effEnd = endMs;
  if (windowKey === 'all') {
    effStart = earliestStepMs > 0 ? earliestStepMs : nowMs - 24 * 3600 * 1000;
    effEnd = latestStepMs > effStart ? latestStepMs : nowMs;
  }
  const spanMs = Math.max(3600 * 1000, effEnd - effStart);
  const useHourly =
    windowKey === 'today' ||
    windowKey === '24h' ||
    windowKey === '5h' ||
    spanMs <= 72 * 3600 * 1000;

  const pad2 = (n) => String(n).padStart(2, '0');
  const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const slots = [];

  if (useHourly) {
    const startD = new Date(effStart);
    startD.setMinutes(0, 0, 0);
    let firstHourMs = startD.getTime();
    const endD = new Date(effEnd);
    endD.setMinutes(0, 0, 0);
    let lastHourMs = endD.getTime();
    if (windowKey === 'today') {
      const minTodayEnd = firstHourMs + 5 * 3600 * 1000;
      if (lastHourMs < minTodayEnd) lastHourMs = minTodayEnd;
    } else if (lastHourMs - firstHourMs < 5 * 3600 * 1000) {
      firstHourMs = lastHourMs - 5 * 3600 * 1000;
    }
    const totalHours = Math.max(2, Math.round((lastHourMs - firstHourMs) / (3600 * 1000)) + 1);
    const stepHours = totalHours > 72 ? Math.ceil(totalHours / 48) : 1;
    const slotMs = stepHours * 3600 * 1000;
    const slotCount = Math.max(2, Math.ceil((lastHourMs - firstHourMs + 3600 * 1000) / slotMs));

    const fD = new Date(firstHourMs);
    const lD = new Date(firstHourMs + (slotCount - 1) * slotMs);
    const isSameDay =
      fD.getFullYear() === lD.getFullYear() &&
      fD.getMonth() === lD.getMonth() &&
      fD.getDate() === lD.getDate();

    for (let idx = 0; idx < slotCount; idx += 1) {
      const sMs = firstHourMs + idx * slotMs;
      const eMs = sMs + slotMs;
      const sd = new Date(sMs);
      const ed = new Date(eMs);
      const hh = `${pad2(sd.getHours())}:00`;
      const endHh = `${pad2(ed.getHours())}:00`;
      const dateStr = `${sd.getMonth() + 1}/${pad2(sd.getDate())}`;
      slots.push({
        index: idx,
        startMs: sMs,
        endMs: eMs,
        granularity: 'hour',
        label: isSameDay ? hh : `${dateStr} ${hh}`,
        fullLabel: `${sd.getMonth() + 1}/${sd.getDate()} ${hh} - ${endHh}`,
        acc: createSliceAccumulator(),
      });
    }
  } else {
    const cursor = new Date(effStart);
    cursor.setHours(0, 0, 0, 0);
    const dayStarts = [];
    let safety = 0;
    while (cursor.getTime() <= effEnd && safety < 3660) {
      dayStarts.push(cursor.getTime());
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      safety += 1;
    }
    while (dayStarts.length < 2) {
      const prev = new Date(dayStarts[0] || effStart);
      prev.setDate(prev.getDate() - 1);
      prev.setHours(0, 0, 0, 0);
      dayStarts.unshift(prev.getTime());
    }
    const firstYear = new Date(dayStarts[0]).getFullYear();
    const lastYear = new Date(dayStarts[dayStarts.length - 1]).getFullYear();
    const showFullYear = firstYear !== lastYear || dayStarts.length > 90;

    for (let i = 0; i < dayStarts.length; i += 1) {
      const sMs = dayStarts[i];
      const endCursor = new Date(sMs);
      endCursor.setDate(endCursor.getDate() + 1);
      endCursor.setHours(0, 0, 0, 0);
      const eMs = endCursor.getTime();
      const sd = new Date(sMs);
      const datePrefix = showFullYear ? `${sd.getFullYear()}/` : '';
      slots.push({
        index: i,
        startMs: sMs,
        endMs: eMs,
        granularity: 'day',
        label: `${sd.getMonth() + 1}/${pad2(sd.getDate())}`,
        fullLabel: `${datePrefix}${sd.getMonth() + 1}/${sd.getDate()} (${WEEKDAY_NAMES[sd.getDay()]})`,
        acc: createSliceAccumulator(),
      });
    }
  }
  return slots;
}

/**
 * 纯函数配额效率计算核心（便于单元测试及后台懒加载复用）。
 */
export function computeQuotaEfficiency({
  conversations = [],
  resolveStepModel = defaultResolveStepModel,
  rateMap = null,
  ledgerEntries = [],
  range = 'cycle',
  customStartMs = 0,
  customEndMs = 0,
  cycleStartMs = 0,
  nowMs = Date.now(),
  accountScope = '',
  hasDedicatedCarbonPool = null,
  hasDedicatedArgonPool = null,
  conversationIds = [],
  projectKeys = [],
  includeCatalog = false,
} = {}) {
  const requestedConvIds = normalizeConversationIdsList(conversationIds);
  const requestedConvSet = new Set(requestedConvIds);
  const requestedProjectKeys = normalizeProjectKeysList(projectKeys);
  const hasCompareRequest = requestedConvIds.length > 0 || requestedProjectKeys.length > 0;
  const safeNow = Number(nowMs) > 0 ? Number(nowMs) : Date.now();
  const win = resolveEfficiencyTimeWindow({
    range,
    customStartMs,
    customEndMs,
    cycleStartMs,
    nowMs: safeNow,
  });

  const poolsDict = rateMap?.pools && typeof rateMap.pools === 'object' ? rateMap.pools : {};
  const dedicatedCarbon =
    hasDedicatedCarbonPool !== null ? Boolean(hasDedicatedCarbonPool) : Boolean(poolsDict.Carbon);
  const dedicatedArgon =
    hasDedicatedArgonPool !== null ? Boolean(hasDedicatedArgonPool) : Boolean(poolsDict.Argon);
  const normAccount = normalizeOwnerAccount(accountScope);

  // 1. 聚合根会话特征（用于自动模式识别与 Handoff Sprint 识别）
  const rootMetaMap = new Map();
  for (let c = 0; c < conversations.length; c += 1) {
    const conv = conversations[c];
    if (!conv || typeof conv !== 'object') continue;
    const cid = String(conv.cascadeId || `conv-${c}`).toLowerCase();
    const rootId = String(conv.rootConversationId || cid).toLowerCase();
    const wsBucket = normalizeWorkspaceBucket(conv.workspaceUri);
    let rm = rootMetaMap.get(rootId);
    if (!rm) {
      rm = {
        rootId,
        workspaceKey: wsBucket?.workspaceKey || '',
        workspaceLabel: wsBucket?.label || '',
        title: String(conv.title || '').trim(),
        hasSubagents: false,
        isSwarm: false,
        hasOrchestrator: false,
        firstStepMs: Infinity,
        lastStepMs: 0,
        compactionCount: 0,
        turnCount: 0,
        peakContextTokens: 0,
        firstPrompt: '',
        isHandoffSprint: false,
        hygieneKey: 'lean_short',
      };
      rootMetaMap.set(rootId, rm);
    }
    if (conv.title && !rm.title) rm.title = String(conv.title).trim();
    if (wsBucket?.workspaceKey && !rm.workspaceKey) {
      rm.workspaceKey = wsBucket.workspaceKey;
    }
    if (wsBucket?.label && !rm.workspaceLabel) {
      rm.workspaceLabel = wsBucket.label;
    }
    if (conv.isSubagent || (Array.isArray(conv.subagentRefs) && conv.subagentRefs.length > 0)) {
      rm.hasSubagents = true;
    }
    if (conv.isSwarm || conv.swarmRole) {
      rm.isSwarm = true;
    }
    const rawSteps = Array.isArray(conv.steps) ? conv.steps : [];
    for (let i = 0; i < rawSteps.length; i += 1) {
      const st = rawSteps[i];
      if (!st || typeof st !== 'object') continue;
      const tMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : parseIsoMs(st.createdAt);
      if (tMs > 0) {
        if (tMs < rm.firstStepMs) rm.firstStepMs = tMs;
        if (tMs > rm.lastStepMs) rm.lastStepMs = tMs;
      }
      if (st.isCompactionStep) rm.compactionCount += 1;
      if (st.isTurnStart) {
        rm.turnCount += 1;
        if (!rm.firstPrompt && (st.turnPromptClean || st.turnPrompt)) {
          rm.firstPrompt = String(st.turnPromptClean || st.turnPrompt).trim();
        }
        if (/^\[(?:swarm|board|monitor)\]/i.test(String(st.turnPromptClean || st.turnPrompt || ''))) {
          rm.isSwarm = true;
        }
      }
      if (st.orchestratorRole || st.orchestratorMeta) {
        rm.hasOrchestrator = true;
      }
      const ctxTok =
        Number(st.estimatedContextTokens) ||
        Number(st.contextBreakdown?.totalTokens) ||
        safeTok(st.inputTokens) + safeTok(st.cacheReadTokens);
      if (ctxTok > rm.peakContextTokens) {
        rm.peakContextTokens = ctxTok;
      }
    }
  }

  // 自动 Handoff 检测：同工作区内前一会话结束/压缩后 <= 6 分钟新开的短精简会话，或标题/首条提示显式包含 handoff
  const rootsByWorkspace = new Map();
  for (const rm of rootMetaMap.values()) {
    if (!Number.isFinite(rm.firstStepMs)) continue;
    if (/\bhandoff\b|\bhand[\s-]?off\b/i.test(`${rm.title} ${rm.firstPrompt}`)) {
      rm.isHandoffSprint = true;
    }
    if (rm.workspaceKey) {
      let list = rootsByWorkspace.get(rm.workspaceKey);
      if (!list) {
        list = [];
        rootsByWorkspace.set(rm.workspaceKey, list);
      }
      list.push(rm);
    }
  }
  for (const list of rootsByWorkspace.values()) {
    list.sort((a, b) => a.firstStepMs - b.firstStepMs);
    for (let i = 1; i < list.length; i += 1) {
      const prev = list[i - 1];
      const cur = list[i];
      const gap = cur.firstStepMs - prev.lastStepMs;
      if (
        gap >= -60_000 &&
        gap <= HANDOFF_GAP_MAX_MS &&
        cur.compactionCount === 0 &&
        cur.turnCount <= 12 &&
        (prev.compactionCount > 0 || prev.peakContextTokens >= 80_000 || prev.turnCount >= 4)
      ) {
        cur.isHandoffSprint = true;
      }
    }
  }
  for (const rm of rootMetaMap.values()) {
    if (rm.isHandoffSprint && rm.compactionCount === 0) {
      rm.hygieneKey = 'handoff_sprint';
    } else if (rm.compactionCount > 0) {
      rm.hygieneKey = 'long_compacted';
    } else if (rm.peakContextTokens >= 100_000) {
      rm.hygieneKey = 'deep_uncompacted';
    } else {
      rm.hygieneKey = 'lean_short';
    }
  }

  // 解析被请求项目的根会话集合（同时支持完整 workspaceKey 与项目目录名模糊回退）
  const requestedProjectMatches = new Map();
  const requestedProjectRootIds = new Set();
  for (let p = 0; p < requestedProjectKeys.length; p += 1) {
    const reqKey = requestedProjectKeys[p];
    const matchInfo = resolveRequestedProjectMatch(reqKey, rootMetaMap);
    requestedProjectMatches.set(reqKey, matchInfo);
    for (const rid of matchInfo.rootIds) {
      requestedProjectRootIds.add(rid);
    }
  }

  // 2. 展开全部步骤（涵盖 30 天基线窗与所选查询窗并集）
  const baselineStartMs = safeNow - ROLLING_BASELINE_DAYS * 24 * 3600 * 1000;
  const supersetStartMs = win.key === 'all' ? 0 : Math.min(baselineStartMs, win.startMs);
  const enrichedSteps = [];

  for (let c = 0; c < conversations.length; c += 1) {
    const conv = conversations[c];
    if (!conv || !Array.isArray(conv.steps) || conv.steps.length === 0) continue;
    const cid = String(conv.cascadeId || `conv-${c}`).toLowerCase();
    const rootId = String(conv.rootConversationId || cid).toLowerCase();
    const rm = rootMetaMap.get(rootId);
    const entryOwner = normalizeOwnerAccount(conv.accountName);

    // 若旧缓存步骤未跑过 cacheBreak 标注，就地对浅拷贝做一次线性标注
    const hasEfficiencyVer = conv.steps.some((s) => Number(s?.efficiencyTelemetryVersion || 0) >= 1);
    const preparedSteps = hasEfficiencyVer
      ? conv.steps
      : annotateCacheBreaks(conv.steps.map((s) => (s && typeof s === 'object' ? { ...s } : s)));

    // 预扫描每个 turn 是否以干净状态收尾（无 canceled / error 步）
    const turnFailedMap = new Map();
    const turnLastCleanIdx = new Map();
    for (let i = 0; i < preparedSteps.length; i += 1) {
      const st = preparedSteps[i];
      if (!st || typeof st !== 'object') continue;
      const tKey = st.turnIndex ?? `step-${i}`;
      const stStatus = resolveStepStatus(st);
      if (stStatus !== 'done') {
        turnFailedMap.set(tKey, true);
      } else if (!st.isCompactionStep) {
        turnLastCleanIdx.set(tKey, i);
      }
    }

    for (let i = 0; i < preparedSteps.length; i += 1) {
      const st = preparedSteps[i];
      if (!st || typeof st !== 'object') continue;
      const isRequestedConv =
        requestedConvSet.has(cid) ||
        requestedConvSet.has(rootId) ||
        requestedProjectRootIds.has(cid) ||
        requestedProjectRootIds.has(rootId);
      const tMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : parseIsoMs(st.createdAt);
      const outOfWindow =
        win.key !== 'all' && tMs > 0 && (tMs < supersetStartMs || tMs > Math.max(win.endMs, safeNow));
      if (outOfWindow && !isRequestedConv) {
        continue;
      }
      const stepOwner = normalizeOwnerAccount(st.accountName) || entryOwner;
      const excludedByCycleAcct = win.key === 'cycle' && normAccount && stepOwner && stepOwner !== normAccount;
      if (excludedByCycleAcct && !isRequestedConv) {
        continue;
      }
      const inGlobalScope = !outOfWindow && !excludedByCycleAcct;

      const mInfo = resolveStepModel(st) || defaultResolveStepModel(st);
      const modelBaseLabel = mInfo.baseLabel || mInfo.label || 'Unknown Model';
      const inTok = safeTok(st.inputTokens);
      const cacheTok = safeTok(st.cacheReadTokens);
      const outTok = safeTok(st.outputTokens);
      const thinkTok = safeTok(st.thinkingTokens);
      const respTok =
        st.responseTokens !== undefined && st.responseTokens !== null
          ? safeTok(st.responseTokens)
          : Math.max(0, outTok - thinkTok);
      const rawCost = computeStepCost(st, mInfo.pricing);
      const costUsd = Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0;
      const poolKey = resolveStepPoolKey(st, mInfo, dedicatedCarbon, dedicatedArgon);

      const thinkingLevel =
        normalizeThinkingLevel(st.thinkingLevel) ||
        extractThinkingLevelFromLabel(
          st.modelDisplayName,
          mInfo.label,
          st.responseModel,
          st.modelKey
        ) ||
        inferThinkingLevelFromTokens(thinkTok, respTok);
      const stepStatus = resolveStepStatus(st);
      const toolProfile = resolveStepToolProfile(st);

      let mode = 'single';
      if (rm?.isSwarm || conv.isSwarm || conv.swarmRole) {
        mode = 'swarm';
      } else if (rm?.hasSubagents || conv.isSubagent) {
        mode = 'subagent';
      } else if (st.orchestratorRole || st.orchestratorMeta || rm?.hasOrchestrator) {
        mode = 'orchestrator';
      }

      let comboModelTitle = modelBaseLabel;
      if (
        mode === 'orchestrator' &&
        st.orchestratorMeta?.planModel &&
        st.orchestratorMeta?.execModel &&
        st.orchestratorMeta.planModel !== st.orchestratorMeta.execModel
      ) {
        const planInfo = resolveStepModel({ modelKey: st.orchestratorMeta.planModel });
        const execInfo = resolveStepModel({ modelKey: st.orchestratorMeta.execModel });
        const pLbl = planInfo?.baseLabel || getBaseModelLabel(st.orchestratorMeta.planModel);
        const eLbl = execInfo?.baseLabel || getBaseModelLabel(st.orchestratorMeta.execModel);
        if (pLbl && eLbl && pLbl !== eLbl) {
          comboModelTitle = `${pLbl} → ${eLbl}`;
        }
      }

      const thinkLabel = THINKING_LEVEL_LABELS[thinkingLevel] || thinkingLevel;
      const modeLabel = MODE_LABELS[mode] || mode;
      const comboKey = `${comboModelTitle}::${thinkingLevel}::${mode}`;
      const comboLabel = `${comboModelTitle} · ${thinkLabel} · ${modeLabel}`;

      const tKey = st.turnIndex ?? `step-${i}`;
      const isCleanStep = !st.isCompactionStep && stepStatus === 'done';
      const isCleanTurnEnd =
        isCleanStep && !turnFailedMap.get(tKey) && turnLastCleanIdx.get(tKey) === i;

      const cleanEditTools = isCleanStep
        ? Math.max(0, toolProfile.edit - Math.min(toolProfile.edit, toolProfile.failed))
        : 0;
      const otherTools = Math.max(0, toolProfile.total - toolProfile.edit);
      const remainingFailed = Math.max(0, toolProfile.failed - toolProfile.edit);
      const cleanOtherTools = isCleanStep ? Math.max(0, otherTools - remainingFailed) : 0;
      const cleanResponseTokens = isCleanStep ? respTok : 0;

      const workUnits = isCleanStep
        ? cleanResponseTokens +
          1500 * (isCleanTurnEnd ? 1 : 0) +
          600 * cleanEditTools +
          250 * cleanOtherTools
        : 0;

      const contextTokens =
        Number(st.estimatedContextTokens) ||
        Number(st.contextBreakdown?.totalTokens) ||
        inTok + cacheTok;
      const maxContextBudgetTokens = Number(st.maxContextBudgetTokens) || 256_000;
      const staticContextTokens = st.contextBreakdown
        ? safeTok(st.contextBreakdown.mcpToolsTokens) +
          safeTok(st.contextBreakdown.skillsTokens) +
          safeTok(st.contextBreakdown.userRulesTokens)
        : 0;

      enrichedSteps.push({
        createdAtMs: tMs,
        cascadeId: cid,
        rootSessionId: rootId,
        turnIndex: st.turnIndex ?? null,
        convOrder: c,
        stepOrder: i,
        inGlobalScope,
        poolKey,
        modelBaseLabel,
        thinkingLevel,
        mode,
        hygieneKey: rm?.hygieneKey || 'lean_short',
        comboKey,
        comboLabel,
        isCompactionStep: Boolean(st.isCompactionStep),
        isTurnStart: Boolean(st.isTurnStart),
        isCleanStep,
        isCleanTurnEnd,
        stepStatus,
        hasAnomaly: Boolean(st.anomaly && Number(st.anomaly.count) > 0),
        toolProfile,
        cleanEditTools,
        cleanOtherTools,
        inputTokens: inTok,
        cacheReadTokens: cacheTok,
        outputTokens: outTok,
        thinkingTokens: thinkTok,
        responseTokens: respTok,
        cleanResponseTokens,
        workUnits,
        costUsd,
        contextTokens,
        maxContextBudgetTokens,
        staticContextTokens,
        cacheBreak: st.cacheBreak?.isBreak ? st.cacheBreak : null,
      });
    }
  }

  // 3. 用 5h 账本 + 变体/模型/池校准费率进行两级配额归因
  const fallbackRateLookup = (rec) => {
    const pInfo = poolsDict[rec.poolKey];
    if (!pInfo) {
      return { ratePctPerUsd: null, win: 'usd', basis: 'api_usd_est', isWeeklyOnly: false };
    }
    const variantKey = `${rec.modelBaseLabel}::${rec.thinkingLevel}`;
    const v5 = pInfo.variantRates5h?.[variantKey];
    if (v5 && v5.samples >= 2 && v5.ratePctPerUsd > 0) {
      return {
        ratePctPerUsd: v5.ratePctPerUsd,
        win: '5h',
        basis: '5h_calibrated',
        isWeeklyOnly: false,
      };
    }
    const m5 = pInfo.modelRates5h?.[rec.modelBaseLabel];
    if (m5 && m5.samples >= 2 && m5.ratePctPerUsd > 0) {
      return {
        ratePctPerUsd: m5.ratePctPerUsd,
        win: '5h',
        basis: '5h_calibrated',
        isWeeklyOnly: false,
      };
    }
    if (pInfo.rate5hPctPerUsd > 0) {
      return {
        ratePctPerUsd: pInfo.rate5hPctPerUsd,
        win: '5h',
        basis: '5h_calibrated',
        isWeeklyOnly: false,
      };
    }
    // 仅在无 5h 桶的周限专属池上回退至 weekly
    const vWk = pInfo.variantRatesWeekly?.[variantKey];
    if (vWk && vWk.samples >= 2 && vWk.ratePctPerUsd > 0) {
      return {
        ratePctPerUsd: vWk.ratePctPerUsd,
        win: 'weekly',
        basis: 'weekly_calibrated',
        isWeeklyOnly: true,
      };
    }
    const mWk = pInfo.modelRatesWeekly?.[rec.modelBaseLabel];
    if (mWk && mWk.samples >= 2 && mWk.ratePctPerUsd > 0) {
      return {
        ratePctPerUsd: mWk.ratePctPerUsd,
        win: 'weekly',
        basis: 'weekly_calibrated',
        isWeeklyOnly: true,
      };
    }
    if (pInfo.rateWeeklyPctPerUsd > 0) {
      return {
        ratePctPerUsd: pInfo.rateWeeklyPctPerUsd,
        win: 'weekly',
        basis: 'weekly_calibrated',
        isWeeklyOnly: true,
      };
    }
    return { ratePctPerUsd: null, win: 'usd', basis: 'api_usd_est', isWeeklyOnly: Boolean(pInfo.isWeeklyOnly) };
  };

  const reconciled = reconcileStepsWithLedger(enrichedSteps, ledgerEntries, fallbackRateLookup);

  // 为每步计算 4 桶浪费归因（基于归因后的 5h 配额份额）
  const baselineHourlyMap = new Map();
  const selectedSteps = [];
  let earliestSelectedMs = Infinity;
  let latestSelectedMs = 0;

  for (let i = 0; i < enrichedSteps.length; i += 1) {
    const rec = enrichedSteps[i];
    const qInfo = reconciled[i];
    const q = Math.max(0, Number(qInfo?.quotaPct) || 0);
    rec.quotaPct = q;
    rec.quotaWin = qInfo?.quotaWin || 'usd';
    rec.quotaBasis = qInfo?.quotaBasis || 'api_usd_est';
    rec.isWeeklyOnlyPool = Boolean(qInfo?.isWeeklyOnlyPool);

    let cacheBreakWastePct = 0;
    if (rec.cacheBreak?.isBreak && rec.cacheBreak.wastedInputTokens > 0 && q > 0) {
      const weightedTokDenom =
        rec.inputTokens + rec.cacheReadTokens * 0.1 + rec.outputTokens * 3;
      const share = clamp(
        rec.cacheBreak.wastedInputTokens / Math.max(1, weightedTokDenom),
        0,
        0.95
      );
      cacheBreakWastePct = q * share;
    }

    const compactionWastePct = rec.isCompactionStep ? q : 0;

    let deepContextDragPct = 0;
    if (!rec.isCompactionStep && q > 0) {
      const deepThresh = Math.min(
        rec.maxContextBudgetTokens * DEEP_CONTEXT_RATIO_THRESHOLD,
        DEEP_CONTEXT_ABS_THRESHOLD
      );
      if (rec.contextTokens > deepThresh) {
        const overFrac = clamp(
          (rec.contextTokens - deepThresh) / Math.max(1, rec.contextTokens),
          0,
          0.5
        );
        deepContextDragPct = q * overFrac * 0.6;
      }
    }

    let excessStaticWastePct = 0;
    if (!rec.isCompactionStep && q > 0 && rec.staticContextTokens > STATIC_CONTEXT_LEAN_BASELINE) {
      const staticOverFrac = clamp(
        (rec.staticContextTokens - STATIC_CONTEXT_LEAN_BASELINE) /
          Math.max(1, rec.contextTokens || rec.staticContextTokens),
        0,
        0.4
      );
      excessStaticWastePct = q * staticOverFrac * 0.5;
    }

    const abortWastePct = rec.stepStatus !== 'done' ? q : 0;
    const anomalyWastePct = rec.stepStatus === 'done' && rec.hasAnomaly ? q * 0.5 : 0;
    const totalWastePct = Math.min(
      q,
      cacheBreakWastePct +
        compactionWastePct +
        deepContextDragPct +
        excessStaticWastePct +
        abortWastePct +
        anomalyWastePct
    );

    rec.cacheBreakWastePct = cacheBreakWastePct;
    rec.compactionWastePct = compactionWastePct;
    rec.deepContextDragPct = deepContextDragPct;
    rec.excessStaticWastePct = excessStaticWastePct;
    rec.abortWastePct = abortWastePct;
    rec.anomalyWastePct = anomalyWastePct;
    rec.totalWastePct = totalWastePct;

    // 30 天滚动小时产出基线
    if (rec.inGlobalScope && rec.createdAtMs >= baselineStartMs && rec.createdAtMs <= safeNow && q > 0) {
      const hourBucket = Math.floor(rec.createdAtMs / (3600 * 1000));
      let hb = baselineHourlyMap.get(hourBucket);
      if (!hb) {
        hb = { work: 0, quota: 0 };
        baselineHourlyMap.set(hourBucket, hb);
      }
      hb.work += rec.workUnits;
      hb.quota += q;
    }

    const inSelected =
      rec.inGlobalScope &&
      (win.key === 'all'
        ? true
        : rec.createdAtMs > 0 && rec.createdAtMs >= win.startMs && rec.createdAtMs <= win.endMs);
    if (inSelected) {
      selectedSteps.push(rec);
      if (rec.createdAtMs > 0) {
        if (rec.createdAtMs < earliestSelectedMs) earliestSelectedMs = rec.createdAtMs;
        if (rec.createdAtMs > latestSelectedMs) latestSelectedMs = rec.createdAtMs;
      }
    }
  }

  // 4. 计算个人 30 天滚动中位产出率 Y_med
  const baselineYields = [];
  for (const hb of baselineHourlyMap.values()) {
    if (hb.quota > EPSILON_QUOTA && hb.work > 0) {
      baselineYields.push(hb.work / hb.quota);
    }
  }
  let medianYield = computeMedian(baselineYields);
  if (!medianYield && selectedSteps.length > 0) {
    const selYields = [];
    for (let i = 0; i < selectedSteps.length; i += 1) {
      const s = selectedSteps[i];
      if (s.quotaPct > EPSILON_QUOTA && s.workUnits > 0) {
        selYields.push(s.workUnits / s.quotaPct);
      }
    }
    medianYield = computeMedian(selYields);
  }

  if (!medianYield && hasCompareRequest) {
    const convYields = [];
    for (let i = 0; i < enrichedSteps.length; i += 1) {
      const s = enrichedSteps[i];
      if (
        (requestedConvSet.has(s.cascadeId) ||
          requestedConvSet.has(s.rootSessionId) ||
          requestedProjectRootIds.has(s.cascadeId) ||
          requestedProjectRootIds.has(s.rootSessionId)) &&
        s.quotaPct > EPSILON_QUOTA &&
        s.workUnits > 0
      ) {
        convYields.push(s.workUnits / s.quotaPct);
      }
    }
    medianYield = computeMedian(convYields);
  }

  // 5. 构建时间序列与 5 组策略队列
  const summaryAcc = createSliceAccumulator();
  const trendSlots = buildTrendSlots(
    win.key,
    win.startMs,
    win.endMs,
    Number.isFinite(earliestSelectedMs) ? earliestSelectedMs : 0,
    latestSelectedMs,
    safeNow
  );
  const slotFirstStart = trendSlots[0]?.startMs ?? 0;
  const slotStepMs =
    trendSlots.length >= 2 ? trendSlots[1].startMs - trendSlots[0].startMs : 3600 * 1000;

  const cohortMaps = {
    byModel: new Map(),
    byThinking: new Map(),
    byMode: new Map(),
    byHygiene: new Map(),
    byCombo: new Map(),
  };

  const getCohortAcc = (map, key, label, meta = {}) => {
    let entry = map.get(key);
    if (!entry) {
      entry = { key, label, meta, acc: createSliceAccumulator() };
      map.set(key, entry);
    }
    return entry.acc;
  };

  for (let i = 0; i < selectedSteps.length; i += 1) {
    const rec = selectedSteps[i];
    accumulateStepIntoSlice(summaryAcc, rec);

    // 归入对应趋势槽
    if (trendSlots.length > 0 && rec.createdAtMs >= slotFirstStart) {
      let idx = Math.floor((rec.createdAtMs - slotFirstStart) / Math.max(1, slotStepMs));
      if (idx >= trendSlots.length) idx = trendSlots.length - 1;
      if (idx >= 0 && idx < trendSlots.length) {
        // 对日历日（跨 DST 23h/25h）做一次边界微调
        while (idx > 0 && rec.createdAtMs < trendSlots[idx].startMs) idx -= 1;
        while (idx < trendSlots.length - 1 && rec.createdAtMs >= trendSlots[idx].endMs) idx += 1;
        if (rec.createdAtMs >= trendSlots[idx].startMs && rec.createdAtMs < trendSlots[idx].endMs) {
          accumulateStepIntoSlice(trendSlots[idx].acc, rec);
        }
      }
    }

    accumulateStepIntoSlice(
      getCohortAcc(cohortMaps.byModel, rec.modelBaseLabel, rec.modelBaseLabel, {
        model: rec.modelBaseLabel,
      }),
      rec
    );
    accumulateStepIntoSlice(
      getCohortAcc(
        cohortMaps.byThinking,
        rec.thinkingLevel,
        THINKING_LEVEL_LABELS[rec.thinkingLevel] || rec.thinkingLevel,
        { thinkingLevel: rec.thinkingLevel }
      ),
      rec
    );
    accumulateStepIntoSlice(
      getCohortAcc(
        cohortMaps.byMode,
        rec.mode,
        MODE_LABELS[rec.mode] || rec.mode,
        { mode: rec.mode }
      ),
      rec
    );
    accumulateStepIntoSlice(
      getCohortAcc(
        cohortMaps.byHygiene,
        rec.hygieneKey,
        HYGIENE_LABELS[rec.hygieneKey] || rec.hygieneKey,
        { hygieneKey: rec.hygieneKey }
      ),
      rec
    );
    accumulateStepIntoSlice(
      getCohortAcc(cohortMaps.byCombo, rec.comboKey, rec.comboLabel, {
        model: rec.modelBaseLabel,
        thinkingLevel: rec.thinkingLevel,
        mode: rec.mode,
      }),
      rec
    );
  }

  const trend = trendSlots.map((slot) => {
    const fin = finalizeSliceMetrics(slot.acc, medianYield);
    return {
      index: slot.index,
      startMs: slot.startMs,
      endMs: slot.endMs,
      granularity: slot.granularity,
      label: slot.label,
      fullLabel: slot.fullLabel,
      ...fin,
    };
  });

  // 计算窗口前半段 vs 后半段活跃桶的效率分变化值（如 +9 / -4）
  const activePoints = trend.filter((pt) => pt.calls > 0 && pt.score !== null);
  let trendDelta = null;
  if (activePoints.length >= 2) {
    const half = Math.floor(activePoints.length / 2);
    const earlyAvg =
      activePoints.slice(0, half).reduce((sum, pt) => sum + pt.score, 0) / Math.max(1, half);
    const lateSlice = activePoints.slice(half);
    const lateAvg =
      lateSlice.reduce((sum, pt) => sum + pt.score, 0) / Math.max(1, lateSlice.length);
    trendDelta = Math.round(lateAvg - earlyAvg);
  }

  const summary = {
    ...finalizeSliceMetrics(summaryAcc, medianYield),
    trendDelta,
    baselineMedianYield: medianYield ? round2(medianYield) : null,
    activePoints: activePoints.length,
    totalPoints: trend.length,
    granularity: trend[0]?.granularity || 'hour',
  };

  const finalizeCohortMap = (map, maxItems = 24) =>
    Array.from(map.values())
      .map((item) => {
        const fin = finalizeSliceMetrics(item.acc, medianYield);
        return {
          key: item.key,
          label: item.label,
          ...item.meta,
          ...fin,
          lowSample: fin.turns < 3,
        };
      })
      .filter((row) => row.calls > 0)
      .sort(
        (a, b) =>
          (b.score ?? -1) - (a.score ?? -1) ||
          Number(a.lowSample) - Number(b.lowSample) ||
          b.turns - a.turns ||
          a.label.localeCompare(b.label)
      )
      .slice(0, maxItems);

  const convSeries =
    requestedConvIds.length > 0
      ? buildConversationComparisonSeries({
          requestedConvIds,
          enrichedSteps,
          rootMetaMap,
          conversations,
          medianYield,
        })
      : [];

  const projectSeries =
    requestedProjectKeys.length > 0
      ? buildProjectComparisonSeries({
          requestedProjectKeys,
          requestedProjectMatches,
          enrichedSteps,
          rootMetaMap,
          medianYield,
        })
      : [];

  const combinedSeries = hasCompareRequest ? [...convSeries, ...projectSeries] : null;

  const availableConversations =
    hasCompareRequest || includeCatalog
      ? collectAvailableEfficiencyCatalog(rootMetaMap)
      : undefined;

  const availableProjects =
    hasCompareRequest || includeCatalog
      ? collectAvailableProjectsCatalog(rootMetaMap)
      : undefined;

  return {
    range: hasCompareRequest ? 'conversations' : win.key,
    startMs: win.startMs,
    endMs: win.endMs,
    generatedAt: new Date(safeNow).toISOString(),
    baselineMedianYield: medianYield ? round2(medianYield) : null,
    summary,
    trend,
    cohorts: {
      byModel: finalizeCohortMap(cohortMaps.byModel, 16),
      byThinking: finalizeCohortMap(cohortMaps.byThinking, 8),
      byMode: finalizeCohortMap(cohortMaps.byMode, 6),
      byHygiene: finalizeCohortMap(cohortMaps.byHygiene, 6),
      byCombo: finalizeCohortMap(cohortMaps.byCombo, 20),
    },
    ...(combinedSeries ? { series: combinedSeries } : {}),
    ...(availableConversations ? { availableConversations } : {}),
    ...(availableProjects ? { availableProjects } : {}),
  };
}

function resolveRequestedProjectMatch(reqKey, rootMetaMap) {
  const norm = String(reqKey || '').trim().toLowerCase();
  const rootIds = new Set();
  let workspaceKey = '';
  let workspaceLabel = '';
  if (!norm) return { rootIds, workspaceKey, workspaceLabel };

  // 1. 优先匹配完整 workspaceKey
  for (const rm of rootMetaMap.values()) {
    if (!rm || !rm.rootId) continue;
    if (rm.workspaceKey && rm.workspaceKey === norm) {
      rootIds.add(rm.rootId);
      if (!workspaceKey) workspaceKey = rm.workspaceKey;
      if (!workspaceLabel && rm.workspaceLabel) workspaceLabel = rm.workspaceLabel;
    }
  }

  // 2. 回退匹配项目短名（如左侧边栏 project-header 显示名）或路径尾段
  if (rootIds.size === 0) {
    const suffix = `/${norm}`;
    for (const rm of rootMetaMap.values()) {
      if (!rm || !rm.rootId) continue;
      const lblLower = String(rm.workspaceLabel || '').trim().toLowerCase();
      if (lblLower === norm || (rm.workspaceKey && rm.workspaceKey.endsWith(suffix))) {
        rootIds.add(rm.rootId);
        if (!workspaceKey && rm.workspaceKey) workspaceKey = rm.workspaceKey;
        if (!workspaceLabel && rm.workspaceLabel) workspaceLabel = rm.workspaceLabel;
      }
    }
  }

  return {
    rootIds,
    workspaceKey: workspaceKey || norm,
    workspaceLabel: workspaceLabel || reqKey,
  };
}

function collectAvailableProjectsCatalog(rootMetaMap, limit = 40) {
  const byKey = new Map();
  for (const rm of rootMetaMap.values()) {
    if (!rm || !rm.rootId) continue;
    const key = String(rm.workspaceKey || '').trim().toLowerCase();
    const label = String(rm.workspaceLabel || '').trim();
    const bucketKey = key || label.toLowerCase();
    if (!bucketKey) continue;
    let entry = byKey.get(bucketKey);
    if (!entry) {
      entry = {
        workspaceKey: key || bucketKey,
        workspaceName: label || key,
        conversationCount: 0,
        turnCount: 0,
        firstStepMs: Infinity,
        lastStepMs: 0,
      };
      byKey.set(bucketKey, entry);
    }
    entry.conversationCount += 1;
    entry.turnCount += Number(rm.turnCount || 0);
    if (Number.isFinite(rm.firstStepMs) && rm.firstStepMs < entry.firstStepMs) {
      entry.firstStepMs = rm.firstStepMs;
    }
    if (Number.isFinite(rm.lastStepMs) && rm.lastStepMs > entry.lastStepMs) {
      entry.lastStepMs = rm.lastStepMs;
    }
    if (!entry.workspaceName && label) entry.workspaceName = label;
  }
  const rows = Array.from(byKey.values()).map((r) => ({
    workspaceKey: r.workspaceKey,
    workspaceName: r.workspaceName,
    conversationCount: r.conversationCount,
    turnCount: r.turnCount,
    firstStepMs: Number.isFinite(r.firstStepMs) ? r.firstStepMs : 0,
    lastStepMs: r.lastStepMs || 0,
  }));
  rows.sort(
    (a, b) =>
      b.lastStepMs - a.lastStepMs ||
      b.conversationCount - a.conversationCount ||
      a.workspaceName.localeCompare(b.workspaceName)
  );
  return rows.slice(0, limit);
}

function buildProjectComparisonSeries({
  requestedProjectKeys,
  requestedProjectMatches,
  enrichedSteps,
  rootMetaMap,
  medianYield,
}) {
  return requestedProjectKeys.map((reqKey) => {
    const matchInfo = requestedProjectMatches.get(reqKey) || {
      rootIds: new Set(),
      workspaceKey: reqKey,
      workspaceLabel: reqKey,
    };
    const { rootIds, workspaceKey, workspaceLabel } = matchInfo;

    const matchingSteps = [];
    for (let i = 0; i < enrichedSteps.length; i += 1) {
      const rec = enrichedSteps[i];
      if (rootIds.has(rec.rootSessionId) || rootIds.has(rec.cascadeId)) {
        matchingSteps.push(rec);
      }
    }
    matchingSteps.sort(
      (a, b) =>
        (a.createdAtMs || 0) - (b.createdAtMs || 0) ||
        a.convOrder - b.convOrder ||
        a.stepOrder - b.stepOrder
    );

    const projSummaryAcc = createSliceAccumulator();
    const allTurnKeys = new Set();
    const synthTurnSeqByCascade = new Map();
    const activeSessions = new Set();
    const dayKeys = new Set();
    const hourKeys = new Set();
    let earliestMs = Infinity;
    let latestMs = 0;

    const stepTurnKeys = new Array(matchingSteps.length);
    for (let i = 0; i < matchingSteps.length; i += 1) {
      const rec = matchingSteps[i];
      accumulateStepIntoSlice(projSummaryAcc, rec);
      activeSessions.add(rec.rootSessionId || rec.cascadeId);
      if (rec.createdAtMs > 0) {
        if (rec.createdAtMs < earliestMs) earliestMs = rec.createdAtMs;
        if (rec.createdAtMs > latestMs) latestMs = rec.createdAtMs;
        const d = new Date(rec.createdAtMs);
        if (!Number.isNaN(d.getTime())) {
          dayKeys.add(`${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`);
          hourKeys.add(`${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}`);
        }
      }
      let tKey = '';
      if (rec.turnIndex !== null && rec.turnIndex !== undefined && rec.turnIndex !== '') {
        tKey = `${rec.cascadeId}::idx::${rec.turnIndex}`;
      } else {
        let seq = synthTurnSeqByCascade.get(rec.cascadeId) || 0;
        if (seq === 0 || rec.isTurnStart) {
          seq += 1;
          synthTurnSeqByCascade.set(rec.cascadeId, seq);
        }
        tKey = `${rec.cascadeId}::seq::${seq}`;
      }
      stepTurnKeys[i] = tKey;
      allTurnKeys.add(tKey);
    }

    const spanMs =
      Number.isFinite(earliestMs) && latestMs > earliestMs ? latestMs - earliestMs : 0;
    const includeYear =
      Number.isFinite(earliestMs) &&
      latestMs > 0 &&
      new Date(earliestMs).getFullYear() !== new Date(latestMs).getFullYear();

    let granularity = 'turn';
    if (spanMs > 72 * 3600 * 1000 && dayKeys.size >= 4) {
      granularity = 'day';
    } else if (spanMs > 6 * 3600 * 1000 && hourKeys.size >= 4) {
      granularity = 'hour';
    } else if (activeSessions.size >= 3) {
      granularity = 'session';
    }

    const buckets = new Map();
    for (let i = 0; i < matchingSteps.length; i += 1) {
      const rec = matchingSteps[i];
      const tMs = rec.createdAtMs || 0;
      let bKey = '';
      let bStartMs = tMs;
      let sessionTitle = '';
      if (granularity === 'day' && tMs > 0) {
        const d = new Date(tMs);
        d.setHours(0, 0, 0, 0);
        bStartMs = d.getTime();
        bKey = `day::${bStartMs}`;
      } else if (granularity === 'hour' && tMs > 0) {
        const d = new Date(tMs);
        d.setMinutes(0, 0, 0);
        bStartMs = d.getTime();
        bKey = `hour::${bStartMs}`;
      } else if (granularity === 'session') {
        const sid = rec.rootSessionId || rec.cascadeId;
        bKey = `session::${sid}`;
        sessionTitle = rootMetaMap.get(sid)?.title || `Conversation ${sid.slice(0, 8)}`;
      } else {
        bKey = stepTurnKeys[i];
      }

      let bucket = buckets.get(bKey);
      if (!bucket) {
        bucket = {
          key: bKey,
          cascadeId: `project:${reqKey}`,
          bucketStartMs: bStartMs,
          firstStepMs: tMs,
          firstOrder: i,
          acc: createSliceAccumulator(),
          peakContextTokens: 0,
          sessions: new Set(),
          turnKeys: new Set(),
          sessionTitle,
        };
        buckets.set(bKey, bucket);
      }
      if (tMs > 0 && (bucket.firstStepMs === 0 || tMs < bucket.firstStepMs)) {
        bucket.firstStepMs = tMs;
      }
      if (rec.contextTokens > bucket.peakContextTokens) {
        bucket.peakContextTokens = rec.contextTokens;
      }
      bucket.sessions.add(rec.rootSessionId || rec.cascadeId);
      bucket.turnKeys.add(stepTurnKeys[i]);
      accumulateStepIntoSlice(bucket.acc, rec);
    }

    const orderedBuckets = Array.from(buckets.values()).sort(
      (a, b) =>
        (a.bucketStartMs || a.firstStepMs || 0) - (b.bucketStartMs || b.firstStepMs || 0) ||
        a.firstOrder - b.firstOrder
    );
    const firstBucketMs = orderedBuckets[0]?.firstStepMs || orderedBuckets[0]?.bucketStartMs || 0;

    const turns = orderedBuckets.map((bucket, idx) => {
      const fin = finalizeSliceMetrics(bucket.acc, medianYield);
      const tMs =
        granularity === 'day' || granularity === 'hour'
          ? bucket.bucketStartMs || bucket.firstStepMs || 0
          : bucket.firstStepMs || 0;
      const minuteOffset =
        firstBucketMs > 0 && tMs > 0
          ? Math.max(0, Math.round((tMs - firstBucketMs) / 60_000))
          : idx * 3;
      let timeLabel = `T${idx + 1}`;
      if (granularity === 'day' && tMs > 0) {
        timeLabel = formatProjectDateLabel(tMs, includeYear);
      } else if (granularity === 'hour' && tMs > 0) {
        timeLabel = formatProjectHourLabel(tMs);
      } else if (granularity === 'session') {
        timeLabel =
          tMs > 0
            ? spanMs > 24 * 3600 * 1000
              ? formatProjectDateLabel(tMs, includeYear)
              : formatTurnClockLabel(tMs)
            : `S${idx + 1}`;
      } else if (tMs > 0) {
        timeLabel =
          spanMs > 24 * 3600 * 1000
            ? `${formatProjectDateLabel(tMs, includeYear)} ${formatTurnClockLabel(tMs)}`
            : formatTurnClockLabel(tMs);
      }

      const sessionsInBucket = bucket.sessions.size;
      const turnsInBucket = Math.max(bucket.turnKeys.size, fin.turns);
      let pointLabel = timeLabel;
      if (granularity === 'session' && bucket.sessionTitle) {
        pointLabel = `${bucket.sessionTitle} · ${timeLabel}`;
      } else if (granularity === 'day' || granularity === 'hour') {
        pointLabel = `${timeLabel} · ${sessionsInBucket} ${sessionsInBucket === 1 ? 'session' : 'sessions'} · ${turnsInBucket} ${turnsInBucket === 1 ? 'turn' : 'turns'}`;
      }

      return {
        turn: idx + 1,
        turnKey: bucket.key,
        cascadeId: `project:${reqKey}`,
        isSubagent: false,
        createdAtMs: tMs,
        minuteOffset,
        timeLabel,
        pointLabel,
        sessions: sessionsInBucket,
        turnsInBucket,
        bucketGranularity: granularity,
        score: fin.score,
        turnsPer1Pct5h: fin.turnsPer1Pct5h,
        wastePct: fin.wastePct,
        subScores: fin.subScores,
        quotaPct: fin.quotaPct,
        quotaBasis: fin.quotaBasis,
        isWeeklyOnlyPool: fin.isWeeklyOnlyPool,
        contextTokens: fin.avgContextTokens || bucket.peakContextTokens || 0,
        peakContextTokens: bucket.peakContextTokens || fin.avgContextTokens || 0,
        cacheHitPct: fin.cacheHitPct,
        calls: fin.calls,
        dominantStrategy: fin.dominantStrategy,
        topWasteCause: fin.topWasteCause,
        wasteBreakdown: fin.wasteBreakdown,
      };
    });

    const summaryFin = finalizeSliceMetrics(projSummaryAcc, medianYield);
    const totalConversations = Math.max(activeSessions.size, rootIds.size);
    const totalTurns = Math.max(allTurnKeys.size, summaryFin.turns);

    return {
      id: `project:${reqKey}`,
      cascadeId: `project:${reqKey}`,
      kind: 'project',
      projectKey: reqKey,
      workspaceKey,
      workspaceName: workspaceLabel,
      found: matchingSteps.length > 0 || rootIds.size > 0,
      title: workspaceLabel,
      conversationCount: totalConversations,
      granularity,
      startMs: Number.isFinite(earliestMs) ? earliestMs : 0,
      endMs: latestMs || 0,
      summary: {
        ...summaryFin,
        conversationCount: totalConversations,
        turnCount: totalTurns,
        turns: totalTurns,
      },
      turns,
    };
  });
}

function collectAvailableEfficiencyCatalog(rootMetaMap, limit = 60) {
  const rows = [];
  for (const rm of rootMetaMap.values()) {
    if (!rm || !rm.rootId) continue;
    rows.push({
      cascadeId: rm.rootId,
      title: rm.title || `Conversation ${rm.rootId.slice(0, 8)}`,
      workspaceName: rm.workspaceLabel || '',
      lastStepMs: Number.isFinite(rm.lastStepMs) ? rm.lastStepMs : 0,
      turnCount: rm.turnCount || 0,
      hasSubagents: Boolean(rm.hasSubagents),
      isSwarm: Boolean(rm.isSwarm),
    });
  }
  rows.sort((a, b) => b.lastStepMs - a.lastStepMs || b.turnCount - a.turnCount || a.title.localeCompare(b.title));
  return rows.slice(0, limit);
}

function buildConversationComparisonSeries({
  requestedConvIds,
  enrichedSteps,
  rootMetaMap,
  conversations,
  medianYield,
}) {
  const convById = new Map();
  for (let c = 0; c < conversations.length; c += 1) {
    const conv = conversations[c];
    if (!conv || typeof conv !== 'object') continue;
    const cid = String(conv.cascadeId || '').toLowerCase();
    if (cid && !convById.has(cid)) convById.set(cid, conv);
  }

  return requestedConvIds.map((reqId) => {
    const matchingSteps = [];
    for (let i = 0; i < enrichedSteps.length; i += 1) {
      const rec = enrichedSteps[i];
      if (rec.cascadeId === reqId || rec.rootSessionId === reqId) {
        matchingSteps.push(rec);
      }
    }
    matchingSteps.sort(
      (a, b) =>
        (a.createdAtMs || 0) - (b.createdAtMs || 0) ||
        a.convOrder - b.convOrder ||
        a.stepOrder - b.stepOrder
    );

    const turnBuckets = new Map();
    const synthTurnSeqByCascade = new Map();
    const convSummaryAcc = createSliceAccumulator();

    for (let i = 0; i < matchingSteps.length; i += 1) {
      const rec = matchingSteps[i];
      accumulateStepIntoSlice(convSummaryAcc, rec);

      let bKey = '';
      if (rec.turnIndex !== null && rec.turnIndex !== undefined && rec.turnIndex !== '') {
        bKey = `${rec.cascadeId}::idx::${rec.turnIndex}`;
      } else {
        let seq = synthTurnSeqByCascade.get(rec.cascadeId) || 0;
        if (seq === 0 || rec.isTurnStart) {
          seq += 1;
          synthTurnSeqByCascade.set(rec.cascadeId, seq);
        }
        bKey = `${rec.cascadeId}::seq::${seq}`;
      }

      let bucket = turnBuckets.get(bKey);
      if (!bucket) {
        bucket = {
          key: bKey,
          cascadeId: rec.cascadeId,
          firstStepMs: rec.createdAtMs || 0,
          firstOrder: i,
          acc: createSliceAccumulator(),
          peakContextTokens: 0,
        };
        turnBuckets.set(bKey, bucket);
      }
      if (rec.createdAtMs > 0 && (bucket.firstStepMs === 0 || rec.createdAtMs < bucket.firstStepMs)) {
        bucket.firstStepMs = rec.createdAtMs;
      }
      if (rec.contextTokens > bucket.peakContextTokens) {
        bucket.peakContextTokens = rec.contextTokens;
      }
      accumulateStepIntoSlice(bucket.acc, rec);
    }

    const orderedBuckets = Array.from(turnBuckets.values()).sort(
      (a, b) => (a.firstStepMs || 0) - (b.firstStepMs || 0) || a.firstOrder - b.firstOrder
    );
    const firstTurnMs = orderedBuckets[0]?.firstStepMs || 0;

    const turns = orderedBuckets.map((bucket, idx) => {
      const fin = finalizeSliceMetrics(bucket.acc, medianYield);
      const tMs = bucket.firstStepMs || 0;
      const minuteOffset =
        firstTurnMs > 0 && tMs > 0
          ? Math.max(0, Math.round((tMs - firstTurnMs) / 60_000))
          : idx * 3;
      return {
        turn: idx + 1,
        turnKey: bucket.key,
        cascadeId: bucket.cascadeId,
        isSubagent: bucket.cascadeId !== reqId,
        createdAtMs: tMs,
        minuteOffset,
        timeLabel: tMs > 0 ? formatTurnClockLabel(tMs) : `T${idx + 1}`,
        score: fin.score,
        turnsPer1Pct5h: fin.turnsPer1Pct5h,
        wastePct: fin.wastePct,
        subScores: fin.subScores,
        quotaPct: fin.quotaPct,
        quotaBasis: fin.quotaBasis,
        isWeeklyOnlyPool: fin.isWeeklyOnlyPool,
        contextTokens: fin.avgContextTokens || bucket.peakContextTokens || 0,
        peakContextTokens: bucket.peakContextTokens || fin.avgContextTokens || 0,
        cacheHitPct: fin.cacheHitPct,
        calls: fin.calls,
        dominantStrategy: fin.dominantStrategy,
        topWasteCause: fin.topWasteCause,
        wasteBreakdown: fin.wasteBreakdown,
      };
    });

    const rm = rootMetaMap.get(reqId);
    const directConv = convById.get(reqId);
    const wsLabel =
      rm?.workspaceLabel ||
      normalizeWorkspaceBucket(directConv?.workspaceUri)?.label ||
      '';
    const title = String(rm?.title || directConv?.title || '').trim() || `Conversation ${reqId.slice(0, 8)}`;
    const summaryFin = finalizeSliceMetrics(convSummaryAcc, medianYield);

    return {
      cascadeId: reqId,
      found: matchingSteps.length > 0 || Boolean(rm || directConv),
      title,
      workspaceName: wsLabel,
      startMs: orderedBuckets[0]?.firstStepMs || (Number.isFinite(rm?.firstStepMs) ? rm.firstStepMs : 0),
      endMs: matchingSteps[matchingSteps.length - 1]?.createdAtMs || rm?.lastStepMs || 0,
      hasSubagents: Boolean(rm?.hasSubagents),
      isSwarm: Boolean(rm?.isSwarm),
      summary: {
        ...summaryFin,
        turnCount: turns.length,
        turns: Math.max(turns.length, summaryFin.turns),
      },
      turns,
    };
  });
}

/**
 * 面向 `/api/efficiency` 的高层入口：收集缓存会话、5h 账本与校准费率后执行计算。
 */
export function buildQuotaEfficiencyPayload({
  endpoint = null,
  accountScope = '',
  resolveStepModel = defaultResolveStepModel,
  range = 'cycle',
  customStartMs = 0,
  customEndMs = 0,
  cycleStartMs = 0,
  nowMs = Date.now(),
  hasDedicatedCarbonPool = null,
  hasDedicatedArgonPool = null,
  conversationIds = [],
  projectKeys = [],
  includeCatalog = false,
} = {}) {
  const requestedConvIds = normalizeConversationIdsList(conversationIds);
  const requestedProjectKeys = normalizeProjectKeysList(projectKeys);
  const hasCompareRequest = requestedConvIds.length > 0 || requestedProjectKeys.length > 0;
  const endpointId = endpoint?.id || 'local';
  const conversations = collectEfficiencyConversations(endpoint);
  const rateMap = getCalibratedRateMap(endpointId, accountScope);
  const win = resolveEfficiencyTimeWindow({
    range,
    customStartMs,
    customEndMs,
    cycleStartMs,
    nowMs,
  });
  const ledgerStartMs =
    win.key === 'all' || hasCompareRequest
      ? 0
      : Math.min(nowMs - ROLLING_BASELINE_DAYS * 24 * 3600 * 1000, win.startMs) - 3600 * 1000;
  const ledgerEntries = getQuotaLedgerEntries({
    endpointId,
    accountScope: win.key === 'cycle' && !hasCompareRequest ? accountScope : '',
    startMs: ledgerStartMs,
    endMs: Math.max(win.endMs, nowMs) + 60_000,
  });

  return computeQuotaEfficiency({
    conversations,
    resolveStepModel,
    rateMap,
    ledgerEntries,
    range: win.key,
    customStartMs,
    customEndMs,
    cycleStartMs,
    nowMs,
    accountScope,
    hasDedicatedCarbonPool,
    hasDedicatedArgonPool,
    conversationIds: requestedConvIds,
    projectKeys: requestedProjectKeys,
    includeCatalog,
  });
}
