/**
 * Obsidian Prism Home-Screen Studio Dashboard Adapter (prism-home-adapter.mjs).
 * Maps Usage Monitor's canonical trajectory cache, multi-window aggregator, and
 * quota pool engine directly into the snapshot format consumed by `home-studio-panel.js`
 * (zero duplicate telemetry engine or `pulse-dashboard` backend).
 *
 * Adapted for antigravity-usage-monitor (GPL-3.0-only) on 2026-11-26.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { hostname as getOsHostname } from 'node:os';
import { join } from 'node:path';
import { DATA_DIR, loadJson, loadSettings, saveJsonAsync } from './config.mjs';
import {
  getEndpointCacheStore,
  getRemoteSidecarHomeSnapshotInvoker,
  listRegisteredRemoteEndpoints,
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
const HOME_CHART_DAILY_MAX_DAYS = 45;
const HOME_CHART_WEEKLY_MAX_DAYS = 280;
const HOME_CHART_MONTHLY_MAX_BUCKETS = 45;
const REMOTE_SIDECAR_HOME_CACHE_TTL_MS = 15 * 60 * 1000;
const REMOTE_SIDECAR_HOME_DISK_TTL_MS = 24 * 60 * 60 * 1000;
const REMOTE_SIDECAR_HOME_TIMEOUT_MS = 10000;
const REMOTE_HOME_WARMUP_FRESH_MS = 2 * 60 * 1000;
const REMOTE_HOME_WARMUP_MISS_COOLDOWN_MS = 25 * 1000;
const HOME_TELEMETRY_BUDGET_WARM_CACHE_MS = 3500;
const HOME_TELEMETRY_BUDGET_EMPTY_CACHE_MS = 5500;
const REMOTE_HOME_DISK_FILE_PREFIX = 'home-snap-';
const REMOTE_HOME_DISK_MAX_ENTRIES = 12;
const REMOTE_HOME_DISK_SCHEMA_VERSION = 1;

function resolveRemoteHomeCacheDir(opts = {}) {
  if (typeof opts?.remoteHomeCacheDir === 'string' && opts.remoteHomeCacheDir.trim()) {
    return opts.remoteHomeCacheDir.trim();
  }
  return join(DATA_DIR, 'remote_caches');
}

function normalizeRemoteHostKey(raw) {
  return String(raw || '').trim().toLowerCase();
}

function buildRemoteHomeSnapFilePath(hostKey, cacheDir) {
  const clean = normalizeRemoteHostKey(hostKey);
  if (!clean || !cacheDir) return '';
  const safePrefix =
    clean
      .replace(/[^a-z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 32) || 'remote';
  const hash = createHash('sha256').update(clean).digest('hex').slice(0, 12);
  return join(cacheDir, `${REMOTE_HOME_DISK_FILE_PREFIX}${safePrefix}-${hash}.json`);
}

function hostKeysMatch(a, b) {
  const ka = normalizeRemoteHostKey(a);
  const kb = normalizeRemoteHostKey(b);
  if (!ka || !kb) return false;
  if (ka === kb || ka.includes(kb) || kb.includes(ka)) return true;
  const cleanA = ka.replace(/^ssh:\/\//, '').replace(/:\d+$/, '').split('@').pop() || '';
  const cleanB = kb.replace(/^ssh:\/\//, '').replace(/:\d+$/, '').split('@').pop() || '';
  const shortA = cleanA.split('.')[0];
  const shortB = cleanB.split('.')[0];
  return Boolean(shortA && shortB && shortA === shortB);
}

function persistRemoteSidecarHomeSnapshotToDisk(endpoint, cacheKey, normalizedSnap, nowMs, cacheDir) {
  const hostKey = normalizeRemoteHostKey(
    endpoint?.stableHostKey || endpoint?.discoveredRemoteHostname || normalizedSnap?.hostMeta?.hostname
  );
  if (!hostKey || !cacheDir) return;
  const filePath = buildRemoteHomeSnapFilePath(hostKey, cacheDir);
  if (!filePath) return;

  try {
    const existing = loadJson(filePath, null);
    const prevSnapshots =
      existing && typeof existing === 'object' && existing.snapshots && typeof existing.snapshots === 'object'
        ? { ...existing.snapshots }
        : {};
    if (endpoint?.remoteSidecarHomeCache instanceof Map) {
      for (const [k, rec] of endpoint.remoteSidecarHomeCache.entries()) {
        if (!rec?.snapshot || typeof rec.snapshot !== 'object') continue;
        const prevTs = Number(prevSnapshots[k]?.fetchedAtMs || 0);
        const recTs = Number(rec.fetchedAtMs || 0);
        if (recTs >= prevTs) {
          prevSnapshots[k] = {
            fetchedAtMs: recTs || nowMs,
            snapshot: rec.snapshot,
          };
        }
      }
    }
    prevSnapshots[cacheKey] = {
      fetchedAtMs: nowMs,
      snapshot: normalizedSnap,
    };
    const keys = Object.keys(prevSnapshots);
    if (keys.length > REMOTE_HOME_DISK_MAX_ENTRIES) {
      keys
        .sort((k1, k2) => Number(prevSnapshots[k1]?.fetchedAtMs || 0) - Number(prevSnapshots[k2]?.fetchedAtMs || 0))
        .slice(0, keys.length - REMOTE_HOME_DISK_MAX_ENTRIES)
        .forEach((k) => {
          delete prevSnapshots[k];
        });
    }
    const workspaceIds = Array.isArray(normalizedSnap?.rollup?.workspaces)
      ? normalizedSnap.rollup.workspaces.map((w) => String(w?.id || '').trim()).filter(Boolean).slice(0, 32)
      : Array.isArray(existing?.workspaceIds)
        ? existing.workspaceIds
        : [];
    const payload = {
      schemaVersion: REMOTE_HOME_DISK_SCHEMA_VERSION,
      savedAtMs: nowMs,
      hostname: String(normalizedSnap?.hostMeta?.hostname || existing?.hostname || '').trim(),
      stableHostKey: String(endpoint?.stableHostKey || existing?.stableHostKey || '').trim(),
      remoteSidecarSettings:
        normalizedSnap?.settings && typeof normalizedSnap.settings === 'object'
          ? {
              autoCloseLocalWindowOnSsh:
                normalizedSnap.settings.autoCloseLocalWindowOnSsh === true,
            }
          : existing?.remoteSidecarSettings && typeof existing.remoteSidecarSettings === 'object'
            ? existing.remoteSidecarSettings
            : null,
      workspaceIds,
      snapshots: prevSnapshots,
    };
    return saveJsonAsync(filePath, payload);
  } catch {
    // Disk persistence is best-effort
    return Promise.resolve(false);
  }
}

function hydrateRemoteSidecarHomeCacheFromDisk(endpoint, nowMs, cacheDir) {
  if (!endpoint || endpoint.remoteSidecarHomeDiskHydrated) return false;
  endpoint.remoteSidecarHomeDiskHydrated = true;
  if (!cacheDir || !existsSync(cacheDir)) return false;

  const sidecarCache =
    endpoint.remoteSidecarHomeCache instanceof Map ? endpoint.remoteSidecarHomeCache : null;
  if (!sidecarCache) return false;

  let files = [];
  try {
    files = readdirSync(cacheDir).filter(
      (name) => name.startsWith(REMOTE_HOME_DISK_FILE_PREFIX) && name.endsWith('.json')
    );
  } catch {
    return false;
  }
  if (files.length === 0) return false;

  const records = [];
  for (const name of files) {
    const rec = loadJson(join(cacheDir, name), null);
    if (!rec || typeof rec !== 'object' || !rec.snapshots || typeof rec.snapshots !== 'object') {
      continue;
    }
    if (nowMs - Number(rec.savedAtMs || 0) >= REMOTE_SIDECAR_HOME_DISK_TTL_MS) continue;
    records.push(rec);
  }
  if (records.length === 0) return false;

  const targetHostHints = [
    endpoint.stableHostKey,
    endpoint.discoveredRemoteHostname,
    endpoint.hasStableHostKey ? endpoint.label : '',
  ].filter(Boolean);

  let matched = null;
  if (targetHostHints.length > 0) {
    matched = records.find((rec) =>
      targetHostHints.some(
        (hint) => hostKeysMatch(hint, rec.stableHostKey) || hostKeysMatch(hint, rec.hostname)
      )
    );
  } else if (listRegisteredRemoteEndpoints().length <= 1 && records.length === 1) {
    // Single active remote SSH window with ephemeral port (e.g. SSH:<port>): safe to hydrate sole saved host
    matched = records[0];
  }
  if (!matched) return false;

  let loadedAny = false;
  for (const [k, entry] of Object.entries(matched.snapshots)) {
    const fetchedAtMs = Number(entry?.fetchedAtMs || matched.savedAtMs || 0);
    if (
      !entry?.snapshot ||
      typeof entry.snapshot !== 'object' ||
      !entry.snapshot.rollup ||
      nowMs - fetchedAtMs >= REMOTE_SIDECAR_HOME_DISK_TTL_MS
    ) {
      continue;
    }
    if (!sidecarCache.has(k)) {
      sidecarCache.set(k, {
        snapshot: {
          ...entry.snapshot,
          ok: true,
          scope: 'remote-sidecar',
          endpoint: {
            id: endpoint.id || 'remote',
            isRemote: true,
          },
        },
        fetchedAtMs,
        fromDiskCache: true,
      });
      loadedAny = true;
    }
  }
  if (loadedAny && matched.hostname && !endpoint.discoveredRemoteHostname) {
    endpoint.discoveredRemoteHostname = String(matched.hostname).trim();
  }
  if (!endpoint.remoteSidecarSettings) {
    const hydratedSettings =
      matched.remoteSidecarSettings && typeof matched.remoteSidecarSettings === 'object'
        ? matched.remoteSidecarSettings
        : Object.values(matched.snapshots).find(
            (e) => e?.snapshot?.settings && typeof e.snapshot.settings === 'object'
          )?.snapshot?.settings || null;
    if (hydratedSettings) {
      endpoint.remoteSidecarSettings = {
        autoCloseLocalWindowOnSsh: hydratedSettings.autoCloseLocalWindowOnSsh === true,
      };
    }
  }
  return loadedAny;
}

function mergeLiveEndpointQuotas(snapshot, endpoint, nowMs) {
  const liveQuotas = endpoint?.quotaSummaryCache?.data;
  if (!liveQuotas || !Array.isArray(liveQuotas.pools) || liveQuotas.pools.length === 0) {
    return snapshot;
  }
  return {
    ...snapshot,
    quotas: {
      groups: toStudioQuotaGroups(liveQuotas, nowMs),
      meta: liveQuotas.meta || snapshot?.quotas?.meta || null,
      activePool: liveQuotas.activePool || snapshot?.quotas?.activePool || null,
    },
  };
}

function storeRemoteSidecarHomeCacheEntry(endpoint, cacheKey, remoteSnap, nowMs, cacheDir) {
  const normalized = {
    ...remoteSnap,
    ok: true,
    scope: 'remote-sidecar',
    fromSidecarCache: false,
    fromDiskCache: false,
    endpoint: {
      id: endpoint?.id || 'remote',
      isRemote: true,
    },
  };
  const snapHost = String(remoteSnap?.hostMeta?.hostname || '').trim();
  if (endpoint && snapHost) {
    endpoint.discoveredRemoteHostname = snapHost;
  }
  if (endpoint && remoteSnap?.settings && typeof remoteSnap.settings === 'object') {
    endpoint.remoteSidecarSettings = {
      autoCloseLocalWindowOnSsh: remoteSnap.settings.autoCloseLocalWindowOnSsh === true,
    };
  }
  const sidecarCache =
    endpoint?.remoteSidecarHomeCache instanceof Map ? endpoint.remoteSidecarHomeCache : null;
  if (sidecarCache) {
    if (sidecarCache.size >= 24 && !sidecarCache.has(cacheKey)) {
      const oldestKey = sidecarCache.keys().next().value;
      if (oldestKey !== undefined) sidecarCache.delete(oldestKey);
    }
    sidecarCache.set(cacheKey, { snapshot: normalized, fetchedAtMs: nowMs, fromDiskCache: false });
  }
  const persistPromise = persistRemoteSidecarHomeSnapshotToDisk(endpoint, cacheKey, normalized, nowMs, cacheDir);
  if (endpoint) {
    endpoint.lastRemoteHomeDiskPersistPromise = persistPromise;
  }
  return normalized;
}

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

function parseDayKey(dayKey) {
  const parts = String(dayKey || '').split('-');
  if (parts.length !== 3) return null;
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  return new Date(y, m - 1, d, 12, 0, 0, 0);
}

function addCalendarDays(date, deltaDays) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + deltaDays, 12, 0, 0, 0);
}

function diffCalendarDays(startDate, endDate) {
  const a = Date.UTC(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
  const b = Date.UTC(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());
  return Math.round((b - a) / 86400000);
}

function copyPositiveModelTotals(src) {
  const out = {};
  if (!src || typeof src !== 'object') return out;
  for (const [mId, val] of Object.entries(src)) {
    const tok = toNum(val);
    if (tok > 0) out[mId] = tok;
  }
  return out;
}

function mergeDayModelsInto(dst, src) {
  if (!src || typeof src !== 'object') return;
  for (const [mId, val] of Object.entries(src)) {
    const tok = toNum(val);
    if (tok > 0) dst[mId] = (dst[mId] || 0) + tok;
  }
}

function emptyDayStats() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 };
}

function copyDayStats(src) {
  const out = emptyDayStats();
  if (!src || typeof src !== 'object') return out;
  out.input = toNum(src.input);
  out.output = toNum(src.output);
  out.cacheRead = toNum(src.cacheRead);
  out.cacheWrite = toNum(src.cacheWrite);
  out.calls = toNum(src.calls);
  return out;
}

function mergeDayStatsInto(dst, src) {
  if (!dst || !src || typeof src !== 'object') return;
  dst.input += toNum(src.input);
  dst.output += toNum(src.output);
  dst.cacheRead += toNum(src.cacheRead);
  dst.cacheWrite += toNum(src.cacheWrite);
  dst.calls += toNum(src.calls);
}

export function buildModelChartSeries(allDayModels, rangeDays, nowDate = new Date(), allDayStats = null) {
  if (!allDayModels || typeof allDayModels !== 'object') return [];
  const hasStats = Boolean(allDayStats && typeof allDayStats === 'object');
  const activeDayKeys = Object.keys(allDayModels)
    .filter((dk) => {
      const m = allDayModels[dk];
      if (!m || typeof m !== 'object') return false;
      for (const v of Object.values(m)) {
        if (toNum(v) > 0) return true;
      }
      return false;
    })
    .sort();
  if (activeDayKeys.length === 0) return [];

  const today = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), 12, 0, 0, 0);
  const todayKey = localDayKey(today.getTime());

  // Fixed window (7d, 30d): continuous daily columns across the exact requested window
  if (rangeDays > 0) {
    const startDate = addCalendarDays(today, -(rangeDays - 1));
    const startKey = localDayKey(startDate.getTime());
    const inRangeKeys = activeDayKeys.filter((dk) => dk >= startKey);
    if (inRangeKeys.length === 0) return [];
    const lastActiveKey = inRangeKeys[inRangeKeys.length - 1];
    const endDate = lastActiveKey > todayKey ? parseDayKey(lastActiveKey) || today : today;
    const totalDays = Math.max(1, diffCalendarDays(startDate, endDate) + 1);
    const cols = [];
    for (let i = 0; i < totalDays; i += 1) {
      const d = addCalendarDays(startDate, i);
      const dk = localDayKey(d.getTime());
      const col = {
        date: dk,
        endDate: dk,
        granularity: 'day',
        models: copyPositiveModelTotals(allDayModels[dk]),
      };
      if (hasStats) col.stats = copyDayStats(allDayStats[dk]);
      cols.push(col);
    }
    return cols;
  }

  // All-time: span from earliest active day to today (or latest active day), auto-bucketing
  // daily (<=45d), weekly (<=280d), monthly (<=45 months), or quarterly (>45 months).
  const firstKey = activeDayKeys[0];
  const lastActiveKey = activeDayKeys[activeDayKeys.length - 1];
  const firstDate = parseDayKey(firstKey);
  const endDate = lastActiveKey > todayKey ? parseDayKey(lastActiveKey) || today : today;
  if (!firstDate) return [];

  const spanDays = Math.max(1, diffCalendarDays(firstDate, endDate) + 1);

  if (spanDays <= HOME_CHART_DAILY_MAX_DAYS) {
    const cols = [];
    for (let i = 0; i < spanDays; i += 1) {
      const d = addCalendarDays(firstDate, i);
      const dk = localDayKey(d.getTime());
      const col = {
        date: dk,
        endDate: dk,
        granularity: 'day',
        models: copyPositiveModelTotals(allDayModels[dk]),
      };
      if (hasStats) col.stats = copyDayStats(allDayStats[dk]);
      cols.push(col);
    }
    return cols;
  }

  if (spanDays <= HOME_CHART_WEEKLY_MAX_DAYS) {
    const firstMonOffset = (firstDate.getDay() + 6) % 7;
    const gridStart = addCalendarDays(firstDate, -firstMonOffset);
    const totalWeeks = Math.floor(diffCalendarDays(gridStart, endDate) / 7) + 1;
    const cols = [];
    for (let w = 0; w < totalWeeks; w += 1) {
      const wStart = addCalendarDays(gridStart, w * 7);
      const wEnd = addCalendarDays(wStart, 6);
      const bStart = wStart < firstDate ? firstDate : wStart;
      const bEnd = wEnd > endDate ? endDate : wEnd;
      const col = {
        date: localDayKey(bStart.getTime()),
        endDate: localDayKey(bEnd.getTime()),
        granularity: 'week',
        models: {},
      };
      if (hasStats) col.stats = emptyDayStats();
      cols.push(col);
    }
    for (const dk of activeDayKeys) {
      const d = parseDayKey(dk);
      if (!d) continue;
      const idx = Math.floor(diffCalendarDays(gridStart, d) / 7);
      if (idx >= 0 && idx < cols.length) {
        mergeDayModelsInto(cols[idx].models, allDayModels[dk]);
        if (hasStats) mergeDayStatsInto(cols[idx].stats, allDayStats[dk]);
      }
    }
    return cols;
  }

  const totalMonths =
    (endDate.getFullYear() - firstDate.getFullYear()) * 12 +
    (endDate.getMonth() - firstDate.getMonth()) +
    1;
  const monthStep = totalMonths <= HOME_CHART_MONTHLY_MAX_BUCKETS ? 1 : 3;
  const baseYear = firstDate.getFullYear();
  const baseMonth = monthStep === 1 ? firstDate.getMonth() : Math.floor(firstDate.getMonth() / 3) * 3;
  const bucketCount =
    Math.floor(
      ((endDate.getFullYear() - baseYear) * 12 + (endDate.getMonth() - baseMonth)) / monthStep
    ) + 1;

  const cols = [];
  for (let i = 0; i < bucketCount; i += 1) {
    const startMonthIdx = baseMonth + i * monthStep;
    const mStart = new Date(baseYear, startMonthIdx, 1, 12, 0, 0, 0);
    const mEnd = new Date(baseYear, startMonthIdx + monthStep, 0, 12, 0, 0, 0);
    const bStart = mStart < firstDate ? firstDate : mStart;
    const bEnd = mEnd > endDate ? endDate : mEnd;
    const col = {
      date: localDayKey(bStart.getTime()),
      endDate: localDayKey(bEnd.getTime()),
      granularity: 'month',
      models: {},
    };
    if (hasStats) col.stats = emptyDayStats();
    cols.push(col);
  }
  for (const dk of activeDayKeys) {
    const d = parseDayKey(dk);
    if (!d) continue;
    const mDiff = (d.getFullYear() - baseYear) * 12 + (d.getMonth() - baseMonth);
    const idx = Math.floor(mDiff / monthStep);
    if (idx >= 0 && idx < cols.length) {
      mergeDayModelsInto(cols[idx].models, allDayModels[dk]);
      if (hasStats) mergeDayStatsInto(cols[idx].stats, allDayStats[dk]);
    }
  }
  return cols;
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
    const cacheDir = resolveRemoteHomeCacheDir(opts);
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
          return storeRemoteSidecarHomeCacheEntry(endpoint, cacheKey, remoteSnap, nowMs, cacheDir);
        }
      } catch {
        // Fallback to cache or desktop-synced remote endpoint snapshot
      }
    }
    if (sidecarCache) {
      if (!endpoint?.remoteSidecarHomeDiskHydrated) {
        hydrateRemoteSidecarHomeCacheFromDisk(endpoint, nowMs, cacheDir);
      }
      const cached = sidecarCache.get(cacheKey);
      const ttlMs = cached?.fromDiskCache
        ? REMOTE_SIDECAR_HOME_DISK_TTL_MS
        : REMOTE_SIDECAR_HOME_CACHE_TTL_MS;
      if (
        cached?.snapshot &&
        nowMs - Number(cached.fetchedAtMs || 0) < ttlMs
      ) {
        return mergeLiveEndpointQuotas(
          {
            ...cached.snapshot,
            scope: 'remote-sidecar',
            fromSidecarCache: true,
            fromDiskCache: Boolean(cached.fromDiskCache),
            cachedAtMs: cached.fetchedAtMs,
          },
          endpoint,
          nowMs
        );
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
      const mergedEntry = prev?.entry?.workspaceUri && !entry.workspaceUri
        ? { ...entry, workspaceUri: prev.entry.workspaceUri }
        : entry;
      mergedByLower.set(cid, { cid, entry: mergedEntry, archived: hasAuthoritativeConvs && !liveConvMap.has(cid) && liveConvMap.size > 0 });
    } else if (prev && !prev.entry?.workspaceUri && entry.workspaceUri) {
      prev.entry = { ...prev.entry, workspaceUri: entry.workspaceUri };
    }
  }
  for (const ext of externalConvos.values()) {
    const cid = String(ext?.cascadeId || '').toLowerCase();
    if (!cid) continue;
    const prev = mergedByLower.get(cid);
    if (!prev || (ext.steps?.length || 0) > (prev.entry?.steps?.length || 0)) {
      const mergedEntry = prev?.entry?.workspaceUri && !ext.workspaceUri
        ? { ...ext, workspaceUri: prev.entry.workspaceUri }
        : ext;
      mergedByLower.set(cid, {
        cid,
        entry: mergedEntry,
        archived: hasAuthoritativeConvs && !liveConvMap.has(cid) && liveConvMap.size > 0,
      });
    } else if (prev && !prev.entry?.workspaceUri && ext.workspaceUri) {
      prev.entry = { ...prev.entry, workspaceUri: ext.workspaceUri };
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
  const allDayStats = Object.create(null);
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

    let wsRaw = String(parentRec?.entry?.workspaceUri || entry?.workspaceUri || '').trim();
    if (!wsRaw) {
      const visited = new Set([cid]);
      let curCid = cid;
      let curRec = entry;
      for (let hop = 0; hop < 5; hop += 1) {
        const liveConv = liveConvMap.get(curCid);
        const cand = String(
          curRec?.workspaceUri || liveConv?.workspaceUri || liveConv?.workspacePath || liveConv?.workspaceName || ''
        ).trim();
        if (cand) {
          wsRaw = cand;
          break;
        }
        const rId = String(curRec?.rootConversationId || liveConv?.rootConversationId || '').trim().toLowerCase();
        const pId = String(curRec?.parentConversationId || liveConv?.parentConversationId || '').trim().toLowerCase();
        const nextCid = pId && !visited.has(pId) ? pId : rId && !visited.has(rId) ? rId : '';
        if (!nextCid) break;
        visited.add(nextCid);
        curCid = nextCid;
        curRec = mergedByLower.get(nextCid)?.entry || null;
      }
    }
    const wsInfo = wsRaw ? normalizeWorkspaceBucket(wsRaw) : null;
    const wsId = wsInfo?.label || '';
    const matchWs = !workspaceFilter || wsId === workspaceFilter;

    if (wsId && (includeArchived || !isArch)) {
      if (!workspaceMap.has(wsId)) {
        workspaceMap.set(wsId, { id: wsId, path: wsInfo.workspacePath, tokens: 0, sessionsSet: new Set(), hasAnyActivity: false });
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
      const cw = toNum(st.cacheWriteTokens);
      const out = resolveStepOutputTokens(st);
      const stepTotal = inp + cr + out;
      const okRange = inRange(dk);

      if (wsId && (includeArchived || !isArch)) {
        const wsEntry = workspaceMap.get(wsId);
        if (stepTotal > 0) wsEntry.hasAnyActivity = true;
        if (okRange) {
          wsEntry.tokens += stepTotal;
          if (!isSub && stepTotal > 0) wsEntry.sessionsSet.add(cid);
        }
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
      if (!allDayStats[dk]) {
        allDayStats[dk] = emptyDayStats();
      }
      allDayStats[dk].input += inp;
      allDayStats[dk].output += out;
      allDayStats[dk].cacheRead += cr;
      allDayStats[dk].cacheWrite += cw;
      allDayStats[dk].calls += 1;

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
    .map((w) => ({ id: w.id, path: w.path, tokens: w.tokens, sessions: w.sessionsSet.size, hasAnyActivity: w.hasAnyActivity }))
    .filter((w) => w.tokens > 0 || w.sessions > 0 || (workspaceFilter && w.id === workspaceFilter && w.hasAnyActivity))
    .map(({ hasAnyActivity, ...w }) => w)
    .sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id));

  const modelDays = buildModelChartSeries(allDayModels, rangeDays, nowDate, allDayStats);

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

/**
 * Proactively warms a remote endpoint's `remoteSidecarHomeCache` (and disk persistence) while
 * its Usage Monitor sidecar iframe is mounted (typically on conversation views before the user
 * returns to the Home screen where Antigravity unmounts the right auxiliary sidecar pane).
 *
 * @param {object|null|undefined} endpoint
 * @param {{
 *   force?: boolean,
 *   ranges?: string[],
 *   remoteSidecarInvoker?: Function,
 *   remoteHomeCacheDir?: string,
 *   timeoutMs?: number,
 * }} [opts]
 * @returns {Promise<object|null>}
 */
export async function warmRemoteSidecarHomeSnapshot(endpoint, opts = {}) {
  if (!endpoint || !endpoint.isRemote) return null;
  if (endpoint.remoteHomeWarmupPromise) {
    return endpoint.remoteHomeWarmupPromise;
  }

  const invoker =
    typeof opts.remoteSidecarInvoker === 'function'
      ? opts.remoteSidecarInvoker
      : getRemoteSidecarHomeSnapshotInvoker();
  if (typeof invoker !== 'function') return null;

  const sidecarCache =
    endpoint.remoteSidecarHomeCache instanceof Map ? endpoint.remoteSidecarHomeCache : null;
  const nowMs = Date.now();
  const force = Boolean(opts.force);
  const allKey = 'all|all|1';
  const cacheDir = resolveRemoteHomeCacheDir(opts);

  if (sidecarCache && !endpoint.remoteSidecarHomeDiskHydrated) {
    hydrateRemoteSidecarHomeCacheFromDisk(endpoint, nowMs, cacheDir);
  }

  if (!force) {
    const existingAll = sidecarCache?.get(allKey);
    if (
      existingAll?.snapshot &&
      !existingAll.fromDiskCache &&
      nowMs - Number(existingAll.fetchedAtMs || 0) < REMOTE_HOME_WARMUP_FRESH_MS
    ) {
      return existingAll.snapshot;
    }
    if (
      Number(endpoint.lastRemoteHomeWarmupMissAtMs || 0) > 0 &&
      nowMs - Number(endpoint.lastRemoteHomeWarmupMissAtMs) < REMOTE_HOME_WARMUP_MISS_COOLDOWN_MS
    ) {
      return null;
    }
  }

  const timeoutMs = Math.max(1500, Number(opts.timeoutMs) || REMOTE_SIDECAR_HOME_TIMEOUT_MS);
  const ranges = Array.isArray(opts.ranges) && opts.ranges.length > 0 ? opts.ranges : ['all', '30d', '7d'];

  const run = (async () => {
    let primarySnap = null;
    for (const rangeId of ranges) {
      const key = `${rangeId}|all|1`;
      if (!force && rangeId !== 'all') {
        const prev = sidecarCache?.get(key);
        if (
          prev?.snapshot &&
          !prev.fromDiskCache &&
          Date.now() - Number(prev.fetchedAtMs || 0) < REMOTE_HOME_WARMUP_FRESH_MS
        ) {
          continue;
        }
      }
      try {
        const raw = await invoker(
          endpoint,
          {
            range: rangeId,
            workspace: 'all',
            includeArchived: true,
            force: false,
            conversationId: '',
          },
          timeoutMs
        );
        if (raw && raw.ok === true && raw.rollup && typeof raw.rollup === 'object') {
          const stored = storeRemoteSidecarHomeCacheEntry(endpoint, key, raw, Date.now(), cacheDir);
          if (rangeId === 'all' || !primarySnap) {
            primarySnap = stored;
          }
          endpoint.lastRemoteHomeWarmupMissAtMs = 0;
        } else if (rangeId === 'all') {
          endpoint.lastRemoteHomeWarmupMissAtMs = Date.now();
          return null;
        }
      } catch {
        if (rangeId === 'all') {
          endpoint.lastRemoteHomeWarmupMissAtMs = Date.now();
          return null;
        }
      }
    }
    if (endpoint?.lastRemoteHomeDiskPersistPromise) {
      await endpoint.lastRemoteHomeDiskPersistPromise.catch(() => false);
    }
    return primarySnap;
  })().finally(() => {
    if (endpoint.remoteHomeWarmupPromise === run) {
      endpoint.remoteHomeWarmupPromise = null;
    }
  });

  endpoint.remoteHomeWarmupPromise = run;
  return run;
}
