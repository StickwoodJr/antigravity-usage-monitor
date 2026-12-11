/**
 * @fileoverview In-memory + DATA_DIR JSONL store for cross-host performance telemetry
 * (Ubuntu dev harness, local Windows desktop bridge, and Windows -> Ubuntu SSH sidecar push)
 * plus O(1) backend span instrumentation.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import {
  PERF_TELEMETRY_SCHEMA_VERSION,
  normalizePerfTelemetryReport,
} from '../shared/perf-telemetry-schema.mjs';
import { DATA_DIR, lsRuntimeEndpoint } from './config.mjs';
import { writeJsonAtomicSync, writeTextFileAtomicSync } from './fs-atomic.mjs';

const PERF_RING_MAX = 100;
const PERF_JSONL_MAX_LINES = 500;
const PERF_JSONL_KEEP_LINES = 300;
const PERF_JSONL_MAX_BYTES = 1.5 * 1024 * 1024;
const PERF_JSONL_COMPACT_TARGET_BYTES = Math.floor(PERF_JSONL_MAX_BYTES * 0.75);
const PERF_COMPACT_CHECK_INTERVAL = 25;
const PERF_JSONL_FILENAME = 'perf-telemetry.jsonl';
const PERF_LATEST_FILENAME = 'perf-telemetry-latest.json';

const perfTelemetryRing = [];
const perfLatestByHost = new Map();
const backendPerfSpans = new Map();
const perfJsonlWriteCountByPath = new Map();
const perfJsonlCreatedDirs = new Set();

function perfStoreNowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function isPerfStoreDiskDisabled() {
  if (lsRuntimeEndpoint?.addr === 'test.invalid') return true;
  if (process?.env?.ANTIGRAVITY_LS_ADDRESS === 'test.invalid') return true;
  return !DATA_DIR;
}

function getPerfStorePaths(baseDir = DATA_DIR) {
  return {
    jsonlPath: join(baseDir, PERF_JSONL_FILENAME),
    latestPath: join(baseDir, PERF_LATEST_FILENAME),
  };
}

function buildPerfHostKey(snap) {
  const plat = String(snap?.platform || 'unknown').trim() || 'unknown';
  const host = String(snap?.hostLabel || 'unknown').trim() || 'unknown';
  const win = String(snap?.windowId || 'default').trim() || 'default';
  return `${plat}:${host}:${win}`;
}

/**
 * Records an O(1) backend timing span in memory without disk I/O.
 *
 * @param {string} name
 * @param {number} durationMs
 * @param {number} [extraCount=1]
 */
export function recordBackendPerfSpan(name, durationMs, extraCount = 1) {
  const key = String(name || '').trim();
  const dur = Number(durationMs);
  if (!key || !Number.isFinite(dur) || dur < 0) return;
  let rec = backendPerfSpans.get(key);
  if (!rec) {
    rec = {
      count: 0,
      totalMs: 0,
      maxMs: 0,
      lastMs: 0,
      lastAt: 0,
    };
    backendPerfSpans.set(key, rec);
  }
  const inc = Math.max(1, Math.round(Number(extraCount) || 1));
  rec.count += inc;
  rec.totalMs += dur;
  if (dur > rec.maxMs) rec.maxMs = dur;
  rec.lastMs = dur;
  rec.lastAt = Date.now();
}

/**
 * Returns aggregated O(1) backend span metrics for diagnostics.
 *
 * @returns {Record<string, { count: number, totalMs: number, avgMs: number, maxMs: number, lastMs: number, lastAt: number }>}
 */
export function getBackendPerfSnapshot() {
  const out = {};
  for (const [k, rec] of backendPerfSpans.entries()) {
    out[k] = {
      count: rec.count,
      totalMs: Math.round(rec.totalMs * 100) / 100,
      avgMs: rec.count > 0 ? Math.round((rec.totalMs / rec.count) * 1000) / 1000 : 0,
      maxMs: Math.round(rec.maxMs * 1000) / 1000,
      lastMs: Math.round(rec.lastMs * 1000) / 1000,
      lastAt: rec.lastAt,
    };
  }
  return out;
}

function appendPerfSnapshotToDisk(entry, baseDir = DATA_DIR) {
  if (!baseDir || (baseDir === DATA_DIR && isPerfStoreDiskDisabled())) {
    return;
  }
  try {
    if (!perfJsonlCreatedDirs.has(baseDir)) {
      mkdirSync(baseDir, { recursive: true });
      perfJsonlCreatedDirs.add(baseDir);
    }
    const { jsonlPath, latestPath } = getPerfStorePaths(baseDir);
    const line = `${JSON.stringify(entry)}\n`;
    appendFileSync(jsonlPath, line, { encoding: 'utf8', mode: 0o600 });

    const nextCount = (perfJsonlWriteCountByPath.get(jsonlPath) || 0) + 1;
    perfJsonlWriteCountByPath.set(jsonlPath, nextCount);

    if (nextCount > PERF_JSONL_MAX_LINES || nextCount % PERF_COMPACT_CHECK_INTERVAL === 0) {
      try {
        const st = statSync(jsonlPath);
        if (st.size > PERF_JSONL_MAX_BYTES || nextCount > PERF_JSONL_MAX_LINES) {
          const keptCount = compactPerfJsonlFile(jsonlPath);
          if (keptCount >= 0) {
            perfJsonlWriteCountByPath.set(jsonlPath, keptCount);
          }
        }
      } catch {
        // Compaction is best-effort
      }
    }

    const latestObj = {
      schemaVersion: PERF_TELEMETRY_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      hostMeta: {
        hostname: hostname(),
        platform: process.platform,
        pid: process.pid,
      },
      backendPerf: getBackendPerfSnapshot(),
      latestByHost: Object.fromEntries(perfLatestByHost.entries()),
    };
    writeJsonAtomicSync(latestPath, latestObj);
  } catch {
    perfJsonlCreatedDirs.delete(baseDir);
    // Never fail runtime requests due to telemetry disk write errors
  }
}

function compactPerfJsonlFile(jsonlPath) {
  try {
    const raw = readFileSync(jsonlPath, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    if (
      lines.length <= PERF_JSONL_MAX_LINES &&
      Buffer.byteLength(raw, 'utf8') <= PERF_JSONL_MAX_BYTES
    ) {
      return lines.length;
    }
    const tail = lines.slice(-PERF_JSONL_KEEP_LINES);
    const kept = [];
    let totalBytes = 0;
    for (let i = tail.length - 1; i >= 0; i -= 1) {
      const lineBytes = Buffer.byteLength(tail[i], 'utf8') + 1;
      if (kept.length > 0 && totalBytes + lineBytes > PERF_JSONL_COMPACT_TARGET_BYTES) {
        break;
      }
      kept.push(tail[i]);
      totalBytes += lineBytes;
    }
    kept.reverse();
    writeTextFileAtomicSync(jsonlPath, kept.length > 0 ? `${kept.join('\n')}\n` : '');
    return kept.length;
  } catch {
    // Non-fatal
    return -1;
  }
}

/**
 * Validates, stores in memory, and persists a performance telemetry snapshot.
 *
 * @param {object} rawSnapshot
 * @param {{ dataDir?: string }} [opts]
 * @returns {{ ok: boolean, hostKey: string, storedCount: number }}
 */
export function ingestPerfTelemetrySnapshot(rawSnapshot, opts = {}) {
  const t0 = perfStoreNowMs();
  const normalized = normalizePerfTelemetryReport({
    ...(rawSnapshot && typeof rawSnapshot === 'object' ? rawSnapshot : {}),
    receivedAt: new Date().toISOString(),
  });
  normalized.receiverHost = String(hostname() || '');
  normalized.receiverPlatform = String(process.platform || '');

  const hostKey = buildPerfHostKey(normalized);
  perfLatestByHost.set(hostKey, normalized);
  perfTelemetryRing.push(normalized);
  while (perfTelemetryRing.length > PERF_RING_MAX) {
    perfTelemetryRing.shift();
  }

  const targetDir = opts?.dataDir !== undefined ? opts.dataDir : DATA_DIR;
  appendPerfSnapshotToDisk(normalized, targetDir);
  recordBackendPerfSpan('perfStore.ingest', perfStoreNowMs() - t0);

  return {
    ok: true,
    hostKey,
    storedCount: perfTelemetryRing.length,
  };
}

/**
 * Reads stored performance telemetry (both in-memory and persisted on disk) or clears it.
 *
 * @param {{ limit?: number|string, source?: string, clear?: boolean|string, dataDir?: string }} [opts]
 * @returns {object}
 */
export function readPerfTelemetryStore(opts = {}) {
  const targetDir = opts?.dataDir !== undefined ? opts.dataDir : DATA_DIR;
  const wantClear = opts?.clear === true || opts?.clear === '1' || opts?.clear === 'true';
  if (wantClear) {
    perfTelemetryRing.length = 0;
    perfLatestByHost.clear();
    backendPerfSpans.clear();
    perfJsonlWriteCountByPath.clear();
    if (targetDir && !(targetDir === DATA_DIR && isPerfStoreDiskDisabled())) {
      try {
        const { jsonlPath, latestPath } = getPerfStorePaths(targetDir);
        if (existsSync(jsonlPath)) writeTextFileAtomicSync(jsonlPath, '');
        if (existsSync(latestPath)) {
          writeJsonAtomicSync(latestPath, {
            schemaVersion: PERF_TELEMETRY_SCHEMA_VERSION,
            updatedAt: new Date().toISOString(),
            hostMeta: { hostname: hostname(), platform: process.platform, pid: process.pid },
            backendPerf: {},
            latestByHost: {},
          });
        }
      } catch {
        // Non-fatal
      }
    }
    return {
      ok: true,
      cleared: true,
      dataDir: targetDir || '',
      latestByHost: {},
      recentSnapshots: [],
      backendPerf: {},
    };
  }

  const limit = Math.max(1, Math.min(200, Number(opts?.limit) || 30));
  const sourceFilter = String(opts?.source || '').trim().toLowerCase();

  let latestByHost = Object.fromEntries(perfLatestByHost.entries());
  let recent = [...perfTelemetryRing];

  if (recent.length === 0 && targetDir && !(targetDir === DATA_DIR && isPerfStoreDiskDisabled())) {
    try {
      const { jsonlPath, latestPath } = getPerfStorePaths(targetDir);
      if (existsSync(latestPath)) {
        const parsedLatest = JSON.parse(readFileSync(latestPath, 'utf8'));
        if (parsedLatest?.latestByHost && typeof parsedLatest.latestByHost === 'object') {
          latestByHost = parsedLatest.latestByHost;
        }
      }
      if (existsSync(jsonlPath)) {
        const lines = readFileSync(jsonlPath, 'utf8').split('\n').filter(Boolean);
        for (const line of lines.slice(-limit)) {
          try {
            recent.push(JSON.parse(line));
          } catch {
            // Skip malformed line
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  if (sourceFilter) {
    recent = recent.filter((item) => String(item?.source || '').toLowerCase() === sourceFilter);
  }

  return {
    ok: true,
    dataDir: targetDir || '',
    latestByHost,
    recentSnapshots: recent.slice(-limit),
    backendPerf: getBackendPerfSnapshot(),
  };
}

/**
 * Resets in-memory telemetry buffers for isolated unit tests.
 */
export function resetPerfTelemetryStoreForTest() {
  perfTelemetryRing.length = 0;
  perfLatestByHost.clear();
  backendPerfSpans.clear();
  perfJsonlWriteCountByPath.clear();
  perfJsonlCreatedDirs.clear();
}
