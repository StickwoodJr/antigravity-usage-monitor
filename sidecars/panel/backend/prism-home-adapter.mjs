/**
 * Obsidian Prism Home-Screen Studio Dashboard Adapter (prism-home-adapter.mjs).
 * Maps Usage Monitor's canonical trajectory cache, multi-window aggregator, and
 * quota pool engine directly into the snapshot format consumed by `home-studio-panel.js`
 * (zero duplicate telemetry engine or `pulse-dashboard` backend).
 *
 * Adapted for antigravity-usage-monitor (GPL-3.0-only) on 2026-11-26.
 */

import { hostname as getOsHostname } from 'node:os';
import { loadSettings } from './config.mjs';
import {
  getEndpointCacheStore,
  getRemoteSidecarHomeSnapshotInvoker,
} from './endpoint-registry.mjs';
import { loadExternalDeepStatsCache } from './local-scanner.mjs';
import { createStepModelResolver, resolveModelInfo } from './model-pricing.mjs';
import { computeQuotaForecast } from './quota-pools.mjs';
import { buildTelemetryPayload } from './telemetry-builder.mjs';
import { normalizeWorkspaceBucket } from './usage-aggregator.mjs';
import { detectHeadlessRemoteHost } from './window-bridge.mjs';

const HOME_HEAT_WEEKS = 26;
const HOME_HEAT_STEPS = 5;
const HOME_CHART_DAYS = 30;
const REMOTE_SIDECAR_HOME_CACHE_TTL_MS = 15 * 60 * 1000;
const REMOTE_SIDECAR_HOME_TIMEOUT_MS = 10000;
const HOME_TELEMETRY_BUDGET_WARM_CACHE_MS = 3500;
const HOME_TELEMETRY_BUDGET_EMPTY_CACHE_MS = 5500;

async function awaitWithBudget(promiseFactory, budgetMs) {
  let timer = 0;
  try {
    const p = Promise.resolve().then(promiseFactory);
    p.catch(() => {});
    return await Promise.race([
      p,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), budgetMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function buildLocalHostMeta() {
  let host = '';
  try {
    host = String(getOsHostname() || '').trim();
  } catch {
    host = '';
  }
  return {
    hostname: host,
    isHeadlessRemote: detectHeadlessRemoteHost(),
  };
}

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function localDayKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function rangeStartDayKey(windowDays, nowDate) {
  if (!(windowDays > 0)) return null;
  const d = new Date(nowDate.getTime());
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (windowDays - 1));
  return localDayKey(d.getTime());
}

function resolveStepOutputTokens(st) {
  const out = toNum(st?.outputTokens);
  if (out > 0) return out;
  return toNum(st?.thinkingTokens) + toNum(st?.responseTokens);
}

function buildHeatGrid(dayTotalsMap, nowDate) {
  const today = new Date(nowDate.getTime());
  today.setHours(0, 0, 0, 0);
  const start = new Date(today);
  start.setDate(start.getDate() - (HOME_HEAT_WEEKS * 7 - 1));
  start.setDate(start.getDate() - start.getDay());
  const cells = [];
  let peak = 0;
  for (const cursor = new Date(start); cursor <= today; cursor.setDate(cursor.getDate() + 1)) {
    const key = localDayKey(cursor.getTime());
    const tokens = toNum(dayTotalsMap[key]);
    if (tokens > peak) peak = tokens;
    cells.push({ date: key, tokens, level: 0 });
  }
  for (const cell of cells) {
    if (cell.tokens > 0 && peak > 0) {
      cell.level = Math.max(
        1,
        Math.min(HOME_HEAT_STEPS, Math.ceil((cell.tokens / peak) * HOME_HEAT_STEPS))
      );
    }
  }
  return { cells, peak };
}

function formatHourBucket(hour, lang) {
  const h = Math.max(0, Math.min(23, Math.floor(toNum(hour))));
  if (String(lang || '').toLowerCase().startsWith('zh')) {
    return `${String(h).padStart(2, '0')}:00`;
  }
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12} ${suffix}`;
}

function toStudioQuotaGroups(quotasPayload, nowMs) {
  const pools = Array.isArray(quotasPayload?.pools) ? quotasPayload.pools : [];
  return pools.map((p) => {
    const rem5h =
      p.remainingFraction !== null && p.remainingFraction !== undefined
        ? Number(p.remainingFraction)
        : p.remainingPct !== null && p.remainingPct !== undefined
          ? Number(p.remainingPct) / 100
          : null;
    const remWk =
      p.weeklyRemainingFraction !== null && p.weeklyRemainingFraction !== undefined
        ? Number(p.weeklyRemainingFraction)
        : p.weeklyRemainingPct !== null && p.weeklyRemainingPct !== undefined
          ? Number(p.weeklyRemainingPct) / 100
          : null;
    const b5h =
      p.has5h && rem5h !== null
        ? {
            id: `${p.poolKey}-5h`,
            remaining: rem5h,
            remainingFraction: rem5h,
            resetTime: p.resetTime || null,
            forecast: p.forecast5h || computeQuotaForecast({ remainingFraction: rem5h, resetTime: p.resetTime }, '5h', nowMs),
          }
        : null;
    const bWk =
      p.hasWeekly && remWk !== null
        ? {
            id: `${p.poolKey}-weekly`,
            remaining: remWk,
            remainingFraction: remWk,
            resetTime: p.weeklyResetTime || null,
            forecast:
              p.forecastWeekly ||
              computeQuotaForecast(
                { remainingFraction: remWk, resetTime: p.weeklyResetTime },
                'weekly',
                nowMs
              ),
          }
        : null;
    return {
      id: p.poolKey,
      name: p.poolLabel || p.poolName || p.poolKey,
      family: p.family || p.poolKey,
      models: Array.isArray(p.models) ? p.models : [],
      pace: p.pace || null,
      windows: {
        ...(b5h ? { '5h': b5h } : {}),
        ...(bWk ? { weekly: bWk } : {}),
      },
      ...(b5h ? { fiveHour: b5h } : {}),
      ...(bWk ? { weekly: bWk } : {}),
    };
  });
}

/**
 * Builds the Home-Screen Studio dashboard snapshot directly from Usage Monitor's
 * telemetry, trajectory cache, and quota pool subsystems.
 *
 * @param {{
 *   range?: string,
 *   workspace?: string,
 *   includeArchived?: boolean,
 *   force?: boolean,
 *   endpoint?: object|null,
 *   conversationId?: string,
 * }} [opts]
 */
export async function buildPrismHomeSnapshot(opts = {}) {
  const rangeId = ['all', '30d', '7d'].includes(String(opts.range || ''))
    ? String(opts.range)
    : 'all';
  const rangeDays = rangeId === '7d' ? 7 : rangeId === '30d' ? 30 : 0;
  const workspaceFilter =
    typeof opts.workspace === 'string' && opts.workspace && opts.workspace !== 'all'
      ? opts.workspace
      : '';
  const includeArchived = opts.includeArchived !== false;
  const endpoint = opts.endpoint || null;
  const isRemote = Boolean(endpoint && endpoint.isRemote);
  const nowDate = new Date();
  const nowMs = nowDate.getTime();
  const startDay = rangeStartDayKey(rangeDays, nowDate);
  const inRange = (dk) => !startDay || dk >= startDay;

  if (isRemote) {
    const cacheKey = `${rangeId}|${workspaceFilter || 'all'}|${+includeArchived}`;
    const sidecarCache =
      endpoint?.remoteSidecarHomeCache instanceof Map ? endpoint.remoteSidecarHomeCache : null;
    const invoker =
      typeof opts.remoteSidecarInvoker === 'function'
        ? opts.remoteSidecarInvoker
        : getRemoteSidecarHomeSnapshotInvoker();
    if (typeof invoker === 'function') {
      try {
        const remoteSnap = await invoker(
          endpoint,
          {
            range: rangeId,
            workspace: workspaceFilter || 'all',
            includeArchived,
            force: Boolean(opts.force),
            conversationId: opts.conversationId || '',
          },
          REMOTE_SIDECAR_HOME_TIMEOUT_MS
        );
        if (remoteSnap && remoteSnap.ok === true && remoteSnap.rollup && typeof remoteSnap.rollup === 'object') {
          const normalized = {
            ...remoteSnap,
            ok: true,
            scope: 'remote-sidecar',
            fromSidecarCache: false,
            endpoint: {
              id: endpoint?.id || 'remote',
              isRemote: true,
            },
          };
          if (sidecarCache) {
            if (sidecarCache.size >= 24 && !sidecarCache.has(cacheKey)) {
              const oldestKey = sidecarCache.keys().next().value;
              if (oldestKey !== undefined) sidecarCache.delete(oldestKey);
            }
            sidecarCache.set(cacheKey, { snapshot: normalized, fetchedAtMs: nowMs });
          }
          return normalized;
        }
      } catch {
        // Fallback to cache or desktop-synced remote endpoint snapshot
      }
    }
    if (!opts.force && sidecarCache) {
      const cached = sidecarCache.get(cacheKey);
      if (
        cached?.snapshot &&
        nowMs - Number(cached.fetchedAtMs || 0) < REMOTE_SIDECAR_HOME_CACHE_TTL_MS
      ) {
        return {
          ...cached.snapshot,
          scope: 'remote-sidecar',
          fromSidecarCache: true,
          cachedAtMs: cached.fetchedAtMs,
        };
      }
    }
  }

  const cacheStore = getEndpointCacheStore(endpoint);
  const preCachedCount = cacheStore.listCachedTrajectoryEntries().length;
  const telemetryBudgetMs =
    preCachedCount > 0 ? HOME_TELEMETRY_BUDGET_WARM_CACHE_MS : HOME_TELEMETRY_BUDGET_EMPTY_CACHE_MS;

  // Single bounded full-scope telemetry fetch: hits warm in-memory snapshot (<1ms) or cold
  // startup boot snapshot (<5ms) with both quotas & conversations, and never hangs past the
  // frontend RPC timeout when LS is slow or cold.
  const telemetry = await awaitWithBudget(
    () =>
      buildTelemetryPayload(opts.conversationId || '', Boolean(opts.quotaRefresh), {
        range: 'all',
        endpoint,
      }),
    telemetryBudgetMs
  );

  const hasFullTelemetry = Boolean(telemetry && telemetry.scope !== 'consumption');
  const hasAuthoritativeConvs = hasFullTelemetry && Array.isArray(telemetry?.conversations);
  const liveConvMap = new Map();
  if (hasAuthoritativeConvs) {
    for (const conv of telemetry.conversations) {
      if (conv?.cascadeId) {
        liveConvMap.set(String(conv.cascadeId).toLowerCase(), conv);
      }
    }
  }

  const externalConvos = isRemote ? new Map() : loadExternalDeepStatsCache();

  const mergedByLower = new Map();
  for (const [rawId, entry] of cacheStore.listCachedTrajectoryEntries()) {
    const cid = String(rawId || '').toLowerCase();
    if (!cid || !entry || typeof entry !== 'object') continue;
    const prev = mergedByLower.get(cid);
    if (!prev || (entry.steps?.length || 0) > (prev.entry?.steps?.length || 0)) {
      mergedByLower.set(cid, { cid, entry, archived: hasAuthoritativeConvs && !liveConvMap.has(cid) && liveConvMap.size > 0 });
    }
  }
  for (const ext of externalConvos.values()) {
    const cid = String(ext?.cascadeId || '').toLowerCase();
    if (!cid) continue;
    const prev = mergedByLower.get(cid);
    if (!prev || (ext.steps?.length || 0) > (prev.entry?.steps?.length || 0)) {
      mergedByLower.set(cid, {
        cid,
        entry: ext,
        archived: hasAuthoritativeConvs && !liveConvMap.has(cid) && liveConvMap.size > 0,
      });
    }
  }

  const resolveModel = createStepModelResolver(new Map());

  let totalTokens = 0;
  let mainTokens = 0;
  let subagentTokens = 0;
  let totalCalls = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let hasArchived = false;
  const sessionSet = new Set();
  const activeSet = new Set();
  const archivedSet = new Set();
  const subagentSessionSet = new Set();
  const activeDaySet = new Set();
  const hourCounts = new Array(24).fill(0);
  const modelTotals = new Map();
  const allDayTotals = Object.create(null);
  const allDayModels = Object.create(null);
  const workspaceMap = new Map();

  for (const { cid, entry, archived } of mergedByLower.values()) {
    const rawRoot = String(entry?.rootConversationId || '').trim().toLowerCase();
    const rawParent = String(entry?.parentConversationId || '').trim().toLowerCase();
    const parentCid =
      rawRoot && rawRoot !== cid
        ? rawRoot
        : rawParent && rawParent !== cid
          ? rawParent
          : '';
    const isSub = Boolean(parentCid || entry?.subagentSpec);
    const parentRec = parentCid ? mergedByLower.get(parentCid) : null;
    const isArch = Boolean(parentRec ? parentRec.archived : archived);
    if (!isSub && isArch) hasArchived = true;

    const wsRaw = String(parentRec?.entry?.workspaceUri || entry?.workspaceUri || '').trim();
    const wsInfo = wsRaw ? normalizeWorkspaceBucket(wsRaw) : null;
    const wsId = wsInfo?.label || '';
    const matchWs = !workspaceFilter || wsId === workspaceFilter;

    if (wsId) {
      if (!workspaceMap.has(wsId)) {
        workspaceMap.set(wsId, { id: wsId, path: wsInfo.workspacePath, tokens: 0, sessionsSet: new Set() });
      }
    }

    const steps = Array.isArray(entry?.steps) ? entry.steps : [];
    let countedInRange = false;
    let countedArchInRange = false;

    for (const st of steps) {
      if (!st || typeof st !== 'object') continue;
      const tMs = toNum(st.createdAtMs);
      if (!(tMs > 0)) continue;
      const dk = localDayKey(tMs);
      const inp = toNum(st.inputTokens);
      const cr = toNum(st.cacheReadTokens);
      const out = resolveStepOutputTokens(st);
      const stepTotal = inp + cr + out;
      const okRange = inRange(dk);

      if (wsId && okRange) {
        const wsEntry = workspaceMap.get(wsId);
        wsEntry.tokens += stepTotal;
        if (!isSub && stepTotal > 0) wsEntry.sessionsSet.add(cid);
      }

      if (!matchWs) continue;
      if (!isSub && isArch && okRange && !countedArchInRange && stepTotal > 0) {
        archivedSet.add(parentCid || cid);
        countedArchInRange = true;
      }
      if (!includeArchived && isArch) continue;

      const modelInfo = resolveModel ? resolveModel(st) : resolveModelInfo(st.modelKey);
      const modelId = String(modelInfo?.baseLabel || modelInfo?.label || modelInfo?.shortName || st.modelKey || 'unknown');

      allDayTotals[dk] = (allDayTotals[dk] || 0) + stepTotal;
      if (!allDayModels[dk]) allDayModels[dk] = Object.create(null);
      allDayModels[dk][modelId] = (allDayModels[dk][modelId] || 0) + stepTotal;

      if (!okRange) continue;

      if (stepTotal > 0) {
        activeDaySet.add(dk);
        if (isSub) subagentSessionSet.add(cid);
        else if (!countedInRange) {
          sessionSet.add(cid);
          if (!isArch) activeSet.add(cid);
          countedInRange = true;
        }
      }

      totalTokens += stepTotal;
      if (isSub) subagentTokens += stepTotal;
      else mainTokens += stepTotal;
      totalCalls += 1;
      totalInput += inp + cr;
      totalCacheRead += cr;
      hourCounts[new Date(tMs).getHours()] += 1;

      if (!modelTotals.has(modelId)) {
        modelTotals.set(modelId, {
          id: modelId,
          family: modelInfo?.family || 'Other',
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          tokens: 0,
          subagentTokens: 0,
          calls: 0,
          sessionsSet: new Set(),
        });
      }
      const mEntry = modelTotals.get(modelId);
      mEntry.input += inp;
      mEntry.output += out;
      mEntry.cacheRead += cr;
      mEntry.tokens += stepTotal;
      mEntry.calls += 1;
      if (isSub) mEntry.subagentTokens += stepTotal;
      else mEntry.sessionsSet.add(cid);
    }
  }

  let bestHour = 0;
  let hourSum = 0;
  for (let h = 0; h < 24; h += 1) {
    hourSum += hourCounts[h];
    if (hourCounts[h] > hourCounts[bestHour]) bestHour = h;
  }
  let fallbackSettings = null;
  if (!telemetry?.settings) {
    try {
      fallbackSettings = loadSettings();
    } catch {
      fallbackSettings = null;
    }
  }
  const effectiveSettings = telemetry?.settings || fallbackSettings;
  const lang = effectiveSettings?.language || 'en-US';
  const peakHour = hourSum > 0 ? formatHourBucket(bestHour, lang) : null;

  const models = Array.from(modelTotals.values())
    .map(({ sessionsSet, ...m }) => {
      const mInp = m.input + m.cacheRead + m.cacheWrite;
      return {
        ...m,
        cacheHitRate: mInp > 0 ? m.cacheRead / mInp : null,
        sessions: sessionsSet.size,
      };
    })
    .sort((a, b) => b.tokens - a.tokens || b.calls - a.calls || a.id.localeCompare(b.id));

  const workspaces = Array.from(workspaceMap.values())
    .map((w) => ({ id: w.id, path: w.path, tokens: w.tokens, sessions: w.sessionsSet.size }))
    .filter((w) => w.tokens > 0 || w.sessions > 0)
    .sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id));

  const chartSpan = rangeDays > 0 && rangeDays < HOME_CHART_DAYS ? rangeDays : HOME_CHART_DAYS;
  const chartStart = rangeStartDayKey(chartSpan, nowDate);
  const modelDays = Object.keys(allDayModels)
    .filter((dk) => dk >= chartStart)
    .sort()
    .map((dk) => ({ date: dk, models: allDayModels[dk] }));

  return {
    ok: true,
    scope: isRemote ? 'remote' : 'local',
    hostMeta: buildLocalHostMeta(),
    cachedSessions: mergedByLower.size,
    range: rangeId,
    workspace: workspaceFilter || 'all',
    includeArchived,
    fetchedAtMs: nowMs,
    endpoint: {
      id: endpoint?.id || 'local',
      isRemote,
    },
    rollup: {
      sessions: sessionSet.size,
      activeSessions: activeSet.size,
      archivedSessions: archivedSet.size,
      hasArchived,
      subagentSessions: subagentSessionSet.size,
      calls: totalCalls,
      tokens: totalTokens,
      mainTokens,
      subagentTokens,
      totalInput,
      cacheReadTokens: totalCacheRead,
      cacheHitRate: totalInput > 0 ? totalCacheRead / totalInput : null,
      activeDays: activeDaySet.size,
      peakHour,
      model: models[0]?.id || null,
      grid: buildHeatGrid(allDayTotals, nowDate),
      models,
      modelDays,
      workspaces,
    },
    quotas: {
      groups: toStudioQuotaGroups(telemetry?.quotas, nowMs),
      meta: telemetry?.quotas?.meta || null,
      activePool: telemetry?.quotas?.activePool || null,
    },
    activeConversationId: telemetry?.activeConversation?.cascadeId || '',
    settings: effectiveSettings || null,
  };
}
