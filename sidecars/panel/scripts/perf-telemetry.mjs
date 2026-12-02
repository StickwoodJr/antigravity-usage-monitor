#!/usr/bin/env node
/**
 * @fileoverview Cross-host performance telemetry CLI for Antigravity Usage Monitor.
 *
 * Modes:
 *   1. --cdp-port <port> / --cdp-url <url> : Attach over CDP (e.g. Windows Electron via SSH -R
 *      tunnel), sample 1s Performance.getMetrics timeseries, capture Chrome Tracing + V8 CPU profile,
 *      read window.__agPerfProbe (or a read-only self-cleaning fallback observer), and emit normalized JSON.
 *   2. --read-sidecar : Inspect DATA_DIR/perf-telemetry-latest.json and perf-telemetry.jsonl.
 *   3. --compare <baseline.json> <target.json> : Compare two normalized reports (Ubuntu vs. Windows).
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  comparePerfTelemetryReports,
  computeFramePacingSummary,
  formatPerfComparisonTable,
  normalizePerfTelemetryReport,
  summarizeChromeTraceEvents,
} from '../shared/perf-telemetry-schema.mjs';

const MAX_TRACE_EVENTS = 250000;

function printHelp() {
  console.log(`Usage: perf-telemetry.mjs [mode] [options]

Modes:
  --cdp-port <port>             Attach to Chrome/Electron CDP on 127.0.0.1:<port>
  --cdp-url <http://...>        Attach to explicit CDP HTTP endpoint
  --read-sidecar                Read sidecar DATA_DIR/perf-telemetry-latest.json & .jsonl
  --compare <base> <target>     Compare two JSON telemetry reports

CDP Capture Options:
  --duration <sec>              Observation window in seconds (default: 15)
  --host-label <label>          Normalized hostLabel (default: windows-ssh)
  --platform <platform>         Normalized platform (default: win32)
  --target-match <regex>        Regex to select specific CDP page target
  --no-trace                    Disable Chrome Tracing collection
  --no-cpu-profile              Disable V8 Profiler sampling
  --out <file.json>             Write normalized report JSON (and .cpuprofile alongside)
  --json                        Print JSON instead of human summary

Sidecar / Compare Options:
  --data-dir <dir>              Override DATA_DIR for --read-sidecar
  --host <hostLabel>            Filter/select host from latestByHost
  --limit <n>                   Max recent JSONL snapshots to read (default: 30)
  --out <file.json>             Write output JSON
  --json                        Print JSON output
  --help, -h                    Show this help message`);
}

function parseArgs(argv) {
  const opts = {
    mode: '',
    cdpUrl: '',
    cdpPort: 0,
    durationSec: 15,
    hostLabel: 'windows-ssh',
    platform: 'win32',
    targetMatch: '',
    trace: true,
    cpuProfile: true,
    outPath: '',
    json: false,
    dataDir: '',
    hostFilter: '',
    limit: 30,
    compareFiles: [],
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] || '');
    if (a === '--help' || a === '-h') {
      opts.help = true;
    } else if (a === '--cdp-port' && argv[i + 1]) {
      opts.mode = 'cdp';
      opts.cdpPort = Number(argv[++i]) || 0;
    } else if (a.startsWith('--cdp-port=')) {
      opts.mode = 'cdp';
      opts.cdpPort = Number(a.slice(11)) || 0;
    } else if (a === '--cdp-url' && argv[i + 1]) {
      opts.mode = 'cdp';
      opts.cdpUrl = String(argv[++i]).replace(/\/+$/, '');
    } else if (a.startsWith('--cdp-url=')) {
      opts.mode = 'cdp';
      opts.cdpUrl = String(a.slice(10)).replace(/\/+$/, '');
    } else if (a === '--read-sidecar') {
      opts.mode = 'read-sidecar';
    } else if (a === '--compare') {
      opts.mode = 'compare';
      if (argv[i + 1] && !argv[i + 1].startsWith('-')) opts.compareFiles.push(argv[++i]);
      if (argv[i + 1] && !argv[i + 1].startsWith('-')) opts.compareFiles.push(argv[++i]);
    } else if (a === '--duration' && argv[i + 1]) {
      opts.durationSec = Math.max(1, Math.min(300, Number(argv[++i]) || 15));
    } else if (a.startsWith('--duration=')) {
      opts.durationSec = Math.max(1, Math.min(300, Number(a.slice(11)) || 15));
    } else if (a === '--host-label' && argv[i + 1]) {
      opts.hostLabel = String(argv[++i]);
    } else if (a.startsWith('--host-label=')) {
      opts.hostLabel = String(a.slice(13));
    } else if (a === '--platform' && argv[i + 1]) {
      opts.platform = String(argv[++i]);
    } else if (a.startsWith('--platform=')) {
      opts.platform = String(a.slice(11));
    } else if (a === '--target-match' && argv[i + 1]) {
      opts.targetMatch = String(argv[++i]);
    } else if (a.startsWith('--target-match=')) {
      opts.targetMatch = String(a.slice(15));
    } else if (a === '--no-trace') {
      opts.trace = false;
    } else if (a === '--trace') {
      opts.trace = true;
    } else if (a === '--no-cpu-profile') {
      opts.cpuProfile = false;
    } else if (a === '--cpu-profile') {
      opts.cpuProfile = true;
    } else if (a === '--out' && argv[i + 1]) {
      opts.outPath = path.resolve(argv[++i]);
    } else if (a.startsWith('--out=')) {
      opts.outPath = path.resolve(a.slice(6));
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--data-dir' && argv[i + 1]) {
      opts.dataDir = path.resolve(argv[++i]);
    } else if (a.startsWith('--data-dir=')) {
      opts.dataDir = path.resolve(a.slice(11));
    } else if (a === '--host' && argv[i + 1]) {
      opts.hostFilter = String(argv[++i]);
    } else if (a.startsWith('--host=')) {
      opts.hostFilter = String(a.slice(7));
    } else if (a === '--limit' && argv[i + 1]) {
      opts.limit = Math.max(1, Math.min(500, Number(argv[++i]) || 30));
    } else if (a.startsWith('--limit=')) {
      opts.limit = Math.max(1, Math.min(500, Number(a.slice(8)) || 30));
    } else if (opts.mode === 'compare' && !a.startsWith('-') && opts.compareFiles.length < 2) {
      opts.compareFiles.push(a);
    }
  }

  if (!opts.cdpUrl && opts.cdpPort > 0) {
    opts.cdpUrl = `http://127.0.0.1:${opts.cdpPort}`;
  }
  return opts;
}

function writeJsonOut(outPath, obj) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(obj, null, 2), 'utf8');
}

function selectHostFromLatestMap(latestByHost, hostHint = '') {
  if (!latestByHost || typeof latestByHost !== 'object') return null;
  const entries = Object.entries(latestByHost);
  if (entries.length === 0) return null;
  if (hostHint) {
    if (latestByHost[hostHint]) return latestByHost[hostHint];
    const hintLower = hostHint.toLowerCase();
    for (const [k, v] of entries) {
      if (k.toLowerCase().includes(hintLower) || String(v?.hostLabel || '').toLowerCase() === hintLower) {
        return v;
      }
    }
  }
  if (entries.length === 1) return entries[0][1];
  // Prefer most recent receivedAt/capturedAt when no host specified
  const sorted = entries
    .map(([, v]) => v)
    .filter((v) => v && typeof v === 'object')
    .sort((a, b) => String(b.receivedAt || b.capturedAt || '').localeCompare(String(a.receivedAt || a.capturedAt || '')));
  return sorted[0] || entries[0][1];
}

function unwrapPerfReport(parsed, hostHint = '') {
  if (!parsed || typeof parsed !== 'object') return {};
  if (parsed.perfReport && typeof parsed.perfReport === 'object') return parsed.perfReport;
  if (parsed.latestByHost && typeof parsed.latestByHost === 'object') {
    return selectHostFromLatestMap(parsed.latestByHost, hostHint) || parsed;
  }
  return parsed;
}

function runCompareMode(opts) {
  if (opts.compareFiles.length < 2) {
    throw new Error('--compare requires two JSON file paths: --compare <baseline.json> <target.json>');
  }
  const baseRaw = JSON.parse(fs.readFileSync(path.resolve(opts.compareFiles[0]), 'utf8'));
  const targetRaw = JSON.parse(fs.readFileSync(path.resolve(opts.compareFiles[1]), 'utf8'));
  const base = unwrapPerfReport(baseRaw, opts.hostFilter);
  const target = unwrapPerfReport(targetRaw, opts.hostFilter);
  const comparison = comparePerfTelemetryReports(base, target);

  if (opts.outPath) {
    writeJsonOut(opts.outPath, comparison);
  }
  if (opts.json) {
    console.log(JSON.stringify(comparison, null, 2));
  } else {
    console.log(formatPerfComparisonTable(comparison));
  }
}

async function runReadSidecarMode(opts) {
  let dataDir = opts.dataDir;
  if (!dataDir) {
    try {
      const cfg = await import('../backend/config.mjs');
      dataDir = cfg.DATA_DIR || '';
    } catch {
      dataDir = '';
    }
  }
  if (!dataDir) {
    throw new Error('DATA_DIR is not resolved; pass --data-dir <dir>');
  }
  const latestPath = path.join(dataDir, 'perf-telemetry-latest.json');
  const jsonlPath = path.join(dataDir, 'perf-telemetry.jsonl');

  let latestDoc = null;
  if (fs.existsSync(latestPath)) {
    latestDoc = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  }

  const recentSnapshots = [];
  let totalJsonlLines = 0;
  if (fs.existsSync(jsonlPath)) {
    const lines = fs.readFileSync(jsonlPath, 'utf8').split('\n').filter(Boolean);
    totalJsonlLines = lines.length;
    for (const line of lines.slice(-opts.limit)) {
      try {
        recentSnapshots.push(JSON.parse(line));
      } catch {
        // Ignore malformed line
      }
    }
  }

  const latestByHost = latestDoc?.latestByHost && typeof latestDoc.latestByHost === 'object'
    ? latestDoc.latestByHost
    : {};
  const hostKeys = Object.keys(latestByHost);
  const selectedReport = opts.hostFilter
    ? selectHostFromLatestMap(latestByHost, opts.hostFilter)
    : hostKeys.length === 1
      ? latestByHost[hostKeys[0]]
      : null;

  const summary = {
    ok: true,
    dataDir,
    updatedAt: latestDoc?.updatedAt || null,
    hostMeta: latestDoc?.hostMeta || null,
    backendPerf: latestDoc?.backendPerf || {},
    hosts: hostKeys,
    totalJsonlLines,
    recentCount: recentSnapshots.length,
    latestByHost,
    ...(selectedReport ? { selectedReport } : {}),
    recentSnapshots,
  };

  if (opts.outPath) {
    writeJsonOut(opts.outPath, selectedReport || summary);
  }

  if (opts.json) {
    console.log(JSON.stringify(selectedReport || summary, null, 2));
    return;
  }

  console.log(`=== SIDECAR PERF TELEMETRY (${dataDir}) ===`);
  console.log(`Updated: ${summary.updatedAt || 'none'} | JSONL lines: ${totalJsonlLines} | Hosts: ${hostKeys.length}`);
  if (hostKeys.length === 0) {
    console.log('No host telemetry snapshots stored yet.');
    return;
  }
  for (const hk of hostKeys) {
    const rep = latestByHost[hk];
    if (!rep) continue;
    const fp = rep.framePacing?.all || {};
    const lt = rep.longTasks?.all || {};
    const comp = rep.inputLatency?.composerAll || {};
    console.log(
      `  - ${hk} (${rep.source || '?'} | ${rep.routeKind || '?'} | working=${Boolean(rep.agentWorking)}): ` +
        `fps=${fp.fps || 0} p95Frame=${fp.p95FrameMs || 0}ms jank33=${fp.jank33Count || 0} ` +
        `longTasks=${lt.count || 0}(max ${lt.maxMs || 0}ms) composerMax=${comp.maxDurationMs || 0}ms ` +
        `dom=${rep.census?.domNodes || 0} blur=${rep.census?.backdropFilterCount || 0}`
    );
  }
}

class SimpleCdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect(timeoutMs = 8000) {
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    await new Promise((resolve, reject) => {
      const tm = setTimeout(() => reject(new Error(`CDP connect timeout: ${this.wsUrl}`)), timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(tm); resolve(); }, { once: true });
      ws.addEventListener('error', (e) => { clearTimeout(tm); reject(e?.error || new Error('CDP ws error')); }, { once: true });
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data || ''));
      } catch {
        return;
      }
      if (Number.isInteger(msg.id)) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          clearTimeout(p.tm);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
          else p.resolve(msg.result);
        }
        return;
      }
      if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const fn of set) {
            try {
              fn(msg.params);
            } catch {}
          }
        }
      }
    });
  }

  on(method, fn) {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(fn);
  }

  off(method, fn) {
    this.listeners.get(method)?.delete(fn);
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error(`CDP not connected (${method})`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const tm = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, tm });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalVal(expression, { awaitPromise = true } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
    });
    if (res?.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'Runtime.evaluate exception'
      );
    }
    return res?.result?.value;
  }

  close() {
    for (const [, p] of this.pending.entries()) {
      clearTimeout(p.tm);
      p.reject(new Error('CDP closed'));
    }
    this.pending.clear();
    this.listeners.clear();
    try {
      this.ws?.close?.();
    } catch {}
    this.ws = null;
  }
}

function metricsArrayToMap(metricsArr) {
  const out = {};
  for (const m of Array.isArray(metricsArr) ? metricsArr : []) {
    if (m?.name) out[m.name] = Number(m.value || 0);
  }
  return out;
}

function extractTopCpuFrames(profile, limit = 25) {
  const nodeMap = new Map();
  for (const node of Array.isArray(profile?.nodes) ? profile.nodes : []) {
    nodeMap.set(node.id, node);
  }
  const samples = Array.isArray(profile?.samples) ? profile.samples : [];
  const timeDeltas = Array.isArray(profile?.timeDeltas) ? profile.timeDeltas : [];
  const frameMap = new Map();

  for (let i = 0; i < samples.length; i += 1) {
    const node = nodeMap.get(samples[i]);
    const cf = node?.callFrame;
    if (!cf) continue;
    const fnName = String(cf.functionName || '(anonymous)');
    if (fnName === '(idle)' || fnName === '(root)') continue;
    const dtUs = Math.max(0, Number(timeDeltas[i] || 0));
    const url = String(cf.url || '').split('?')[0];
    const line = Number.isFinite(Number(cf.lineNumber)) ? Number(cf.lineNumber) : -1;
    const col = Number.isFinite(Number(cf.columnNumber)) ? Number(cf.columnNumber) : -1;
    const key = `${url}:${line}:${col}:${fnName}`;
    let entry = frameMap.get(key);
    if (!entry) {
      entry = { functionName: fnName, url, line, col, selfUs: 0 };
      frameMap.set(key, entry);
    }
    entry.selfUs += dtUs;
  }

  return Array.from(frameMap.values())
    .sort((a, b) => b.selfUs - a.selfUs)
    .slice(0, limit)
    .map((f) => ({
      subsystem: f.url.includes('ag-prism') ? 'prism' : f.url.includes('app.js') ? 'overlay' : 'host',
      functionName: f.functionName,
      selfMs: Number((f.selfUs / 1000).toFixed(2)),
      url: f.url.slice(-96),
      line: f.line,
      col: f.col,
      snippet: '',
    }));
}

function selectCdpPageTarget(targets, targetMatchRegex = '') {
  const pages = (Array.isArray(targets) ? targets : []).filter(
    (t) =>
      t &&
      t.webSocketDebuggerUrl &&
      t.type === 'page' &&
      !String(t.url || '').startsWith('devtools://')
  );
  if (pages.length === 0) return null;
  if (targetMatchRegex) {
    const re = new RegExp(targetMatchRegex, 'i');
    const matched = pages.find((p) => re.test(`${p.title || ''} ${p.url || ''}`));
    if (matched) return matched;
  }
  const preferred = pages.find((p) => /vscode-file:\/\/|antigravity|127\.0\.0\.1/i.test(String(p.url || '')));
  return preferred || pages[0];
}

const FALLBACK_OBSERVER_EXPR = `(() => {
  if (window.__agTempPerfFallback) {
    try { window.__agTempPerfFallback.destroy(); } catch {}
  }
  const RUNNING_SEL = '[data-testid="input-cancel-button"], [data-testid="stop-button"], [data-testid="cancel-button"], [data-testid="agent-loading"], [data-testid="thinking-collapsible-trigger"][data-op-thought-state="streaming"], button[aria-label*="Stop" i]';
  let workingCached = false;
  let workingCheckedAt = -1;
  const isWorkingNow = (ts) => {
    const now = typeof ts === 'number' && ts > 0 ? ts : performance.now();
    if (workingCheckedAt >= 0 && Math.abs(now - workingCheckedAt) < 250) return workingCached;
    workingCheckedAt = now;
    try {
      const nodes = document.querySelectorAll(RUNNING_SEL);
      let hit = false;
      for (let i = 0; i < nodes.length; i += 1) {
        const n = nodes[i];
        if (!n || n.hidden === true || n.isConnected === false) continue;
        if (n.closest && n.closest('[data-testid="subagent-tab-conversation"], [hidden], .hidden')) continue;
        if (n.style && (n.style.display === 'none' || n.style.visibility === 'hidden')) continue;
        hit = true;
        break;
      }
      workingCached = hit;
    } catch {
      workingCached = false;
    }
    return workingCached;
  };

  const frameDeltas = [];
  const frameDeltasWorking = [];
  const frameDeltasIdle = [];
  let rafId = 0;
  let lastTs = 0;
  let destroyed = false;
  const lt = { count: 0, totalMs: 0, maxMs: 0 };
  const ltWork = { count: 0, totalMs: 0, maxMs: 0 };
  const ltIdle = { count: 0, totalMs: 0, maxMs: 0 };
  const evDurs = [];
  let evMaxDur = 0, evMaxIn = 0, evMaxProc = 0, evMaxPres = 0, pointerMaxMs = 0;
  let lsCount = 0, lsScore = 0;

  const tick = (ts) => {
    if (destroyed) return;
    if (lastTs > 0 && ts > lastTs) {
      const dt = Math.min(1000, ts - lastTs);
      frameDeltas.push(dt);
      if (isWorkingNow(ts)) frameDeltasWorking.push(dt);
      else frameDeltasIdle.push(dt);
    }
    lastTs = ts;
    rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);

  const observers = [];
  if (typeof PerformanceObserver === 'function') {
    try {
      const o1 = new PerformanceObserver((list) => {
        const w = isWorkingNow();
        for (const e of list.getEntries()) {
          lt.count += 1;
          lt.totalMs += e.duration;
          if (e.duration > lt.maxMs) lt.maxMs = e.duration;
          const b = w ? ltWork : ltIdle;
          b.count += 1;
          b.totalMs += e.duration;
          if (e.duration > b.maxMs) b.maxMs = e.duration;
        }
      });
      o1.observe({ type: 'longtask', buffered: false });
      observers.push(o1);
    } catch {}
    try {
      const o2 = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          const d = Number(e.duration || 0);
          if (e.name === 'pointermove') {
            if (d > pointerMaxMs) pointerMaxMs = d;
            continue;
          }
          if (/^(keydown|keyup|input|beforeinput)$/.test(e.name || '')) {
            evDurs.push(d);
            if (d > evMaxDur) evMaxDur = d;
            const inDelay = Math.max(0, Number(e.processingStart || 0) - Number(e.startTime || 0));
            const proc = Math.max(0, Number(e.processingEnd || 0) - Number(e.processingStart || 0));
            const pres = Math.max(0, Number(e.startTime || 0) + d - Number(e.processingEnd || 0));
            if (inDelay > evMaxIn) evMaxIn = inDelay;
            if (proc > evMaxProc) evMaxProc = proc;
            if (pres > evMaxPres) evMaxPres = pres;
          }
        }
      });
      o2.observe({ type: 'event', durationThreshold: 0, buffered: false });
      observers.push(o2);
    } catch {}
    try {
      const o3 = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (!e.hadRecentInput) {
            lsCount += 1;
            lsScore += Number(e.value || 0);
          }
        }
      });
      o3.observe({ type: 'layout-shift', buffered: false });
      observers.push(o3);
    } catch {}
  }

  function sampleCensus() {
    const all = document.getElementsByTagName('*');
    const domNodes = all.length;
    let backdropFilterCount = 0;
    const step = domNodes > 400 ? Math.ceil(domNodes / 400) : 1;
    let estHits = 0;
    for (let i = 0; i < domNodes; i += step) {
      const cs = getComputedStyle(all[i]);
      if ((cs.backdropFilter && cs.backdropFilter !== 'none') || (cs.webkitBackdropFilter && cs.webkitBackdropFilter !== 'none')) {
        estHits += 1;
      }
    }
    backdropFilterCount = estHits * step;
    const canvases = [];
    let activeMp = 0;
    const canvasEls = document.querySelectorAll('canvas');
    for (let i = 0; i < Math.min(canvasEls.length, 24); i += 1) {
      const c = canvasEls[i];
      const r = c.getBoundingClientRect();
      const visible = r.width > 0 && r.height > 0;
      if (visible) activeMp += (c.width * c.height) / 1e6;
      canvases.push({
        tag: (c.id || c.className || 'canvas').toString().slice(0, 48),
        backingWidth: c.width || 0,
        backingHeight: c.height || 0,
        cssWidth: Math.round(r.width),
        cssHeight: Math.round(r.height),
        visible,
      });
    }
    let gpuRenderer = '';
    try {
      const glC = document.createElement('canvas');
      const gl = glC.getContext('webgl');
      const dbg = gl?.getExtension?.('WEBGL_debug_renderer_info');
      if (dbg) gpuRenderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '');
    } catch {}
    return {
      environment: {
        devicePixelRatio: window.devicePixelRatio || 1,
        viewportWidth: window.innerWidth || 0,
        viewportHeight: window.innerHeight || 0,
        hardwareConcurrency: navigator.hardwareConcurrency || 0,
        gpuRenderer,
      },
      census: {
        domNodes,
        backdropFilterCount,
        activeCanvasMegapixels: Math.round(activeMp * 1000) / 1000,
        canvases,
      },
    };
  }

  window.__agTempPerfFallback = {
    snapshot() {
      const sortedEv = [...evDurs].sort((a, b) => a - b);
      const p95Ev = sortedEv.length ? sortedEv[Math.floor((sortedEv.length - 1) * 0.95)] : 0;
      const c = sampleCensus();
      return {
        source: 'cdp-fallback-observer',
        routeKind: document.querySelector('[data-testid="conversation-view"]') ? 'conversation' : (document.querySelector('.agy-home') ? 'home' : 'other'),
        agentWorking: isWorkingNow(),
        frameDeltas,
        frameDeltasWorking,
        frameDeltasIdle,
        longTasks: { all: lt, working: ltWork, idle: ltIdle },
        inputLatency: {
          composerAll: {
            count: evDurs.length,
            p95DurationMs: p95Ev,
            maxDurationMs: evMaxDur,
            maxInputDelayMs: evMaxIn,
            maxProcessingMs: evMaxProc,
            maxPresentationDelayMs: evMaxPres,
          },
          pointerMaxMs,
          layoutShiftCount: lsCount,
          layoutShiftScore: lsScore,
        },
        ...c,
      };
    },
    destroy() {
      destroyed = true;
      if (rafId) cancelAnimationFrame(rafId);
      for (const o of observers) { try { o.disconnect(); } catch {} }
      delete window.__agTempPerfFallback;
    },
  };
  return true;
})()`;

async function runCdpCaptureMode(opts) {
  if (!opts.cdpUrl) {
    throw new Error('Pass --cdp-port <port> or --cdp-url <http://...>');
  }
  const targetsRes = await fetch(`${opts.cdpUrl}/json/list`);
  if (!targetsRes.ok) {
    throw new Error(`Failed to list CDP targets from ${opts.cdpUrl}: HTTP ${targetsRes.status}`);
  }
  const targets = await targetsRes.json();
  const target = selectCdpPageTarget(targets, opts.targetMatch);
  if (!target) {
    throw new Error(`No suitable page target found at ${opts.cdpUrl}/json/list`);
  }

  const cdp = new SimpleCdpClient(target.webSocketDebuggerUrl);
  await cdp.connect();

  let usedFallback = false;
  const traceEvents = [];
  let traceActive = false;
  let cpuActive = false;
  let onTraceData = null;

  try {
    await Promise.all([cdp.send('Performance.enable'), cdp.send('Runtime.enable')]);

    const hasProbe = await cdp.evalVal('Boolean(window.__agPerfProbe && typeof window.__agPerfProbe.snapshot === "function")');
    if (hasProbe) {
      await cdp.evalVal(`window.__agPerfProbe.startBurst(${Math.min(opts.durationSec * 1000, 4000)})`);
    } else {
      usedFallback = true;
      await cdp.evalVal(FALLBACK_OBSERVER_EXPR);
    }

    if (opts.trace) {
      onTraceData = (params) => {
        const vals = Array.isArray(params?.value) ? params.value : [];
        for (let i = 0; i < vals.length; i += 1) {
          if (traceEvents.length < MAX_TRACE_EVENTS) {
            traceEvents.push(vals[i]);
          }
        }
      };
      cdp.on('Tracing.dataCollected', onTraceData);
      try {
        await cdp.send('Tracing.start', {
          categories: 'devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.frame,blink.user_timing,v8.execute,gpu,cc',
          transferMode: 'ReportEvents',
        });
        traceActive = true;
      } catch {
        cdp.off('Tracing.dataCollected', onTraceData);
      }
    }

    if (opts.cpuProfile) {
      try {
        await cdp.send('Profiler.enable', {}, 15000);
        await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
        await cdp.send('Profiler.start');
        cpuActive = true;
      } catch {
        cpuActive = false;
      }
    }

    const startMetrics = metricsArrayToMap((await cdp.send('Performance.getMetrics')).metrics);
    let prevMetrics = startMetrics;
    const timeseries = [];
    const tStart = Date.now();

    for (let sec = 1; sec <= opts.durationSec; sec += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      if (hasProbe && sec % 3 === 0) {
        await cdp.evalVal(`window.__agPerfProbe?.startBurst?.(3500)`).catch(() => {});
      }
      const cur = metricsArrayToMap((await cdp.send('Performance.getMetrics')).metrics);
      const numDeltaMs = (k) => Number((((cur[k] || 0) - (prevMetrics[k] || 0)) * 1000).toFixed(2));
      timeseries.push({
        tSec: Number(((Date.now() - tStart) / 1000).toFixed(2)),
        taskMs: numDeltaMs('TaskDuration'),
        scriptMs: numDeltaMs('ScriptDuration'),
        layoutMs: numDeltaMs('LayoutDuration'),
        recalcStyleMs: numDeltaMs('RecalcStyleDuration'),
        layoutCount: Math.round((cur.LayoutCount || 0) - (prevMetrics.LayoutCount || 0)),
        recalcStyleCount: Math.round((cur.RecalcStyleCount || 0) - (prevMetrics.RecalcStyleCount || 0)),
        nodes: Math.round(cur.Nodes || 0),
        jsHeapMB: Number(((cur.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
      });
      prevMetrics = cur;
    }

    const endMetrics = prevMetrics;
    const cdpMetrics = {
      TaskDuration: Number((((endMetrics.TaskDuration || 0) - (startMetrics.TaskDuration || 0)) * 1000).toFixed(2)),
      ScriptDuration: Number((((endMetrics.ScriptDuration || 0) - (startMetrics.ScriptDuration || 0)) * 1000).toFixed(2)),
      LayoutDuration: Number((((endMetrics.LayoutDuration || 0) - (startMetrics.LayoutDuration || 0)) * 1000).toFixed(2)),
      RecalcStyleDuration: Number((((endMetrics.RecalcStyleDuration || 0) - (startMetrics.RecalcStyleDuration || 0)) * 1000).toFixed(2)),
      LayoutCount: Math.round((endMetrics.LayoutCount || 0) - (startMetrics.LayoutCount || 0)),
      RecalcStyleCount: Math.round((endMetrics.RecalcStyleCount || 0) - (startMetrics.RecalcStyleCount || 0)),
      V8CompileDuration: Number((((endMetrics.V8CompileDuration || 0) - (startMetrics.V8CompileDuration || 0)) * 1000).toFixed(2)),
      NodesEnd: Math.round(endMetrics.Nodes || 0),
      JSHeapMB: Number(((endMetrics.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
    };

    let topFrames = [];
    if (cpuActive) {
      try {
        const { profile } = await cdp.send('Profiler.stop', {}, 20000);
        cpuActive = false;
        topFrames = extractTopCpuFrames(profile, 25);
        if (opts.outPath && profile) {
          const cpuOut = `${opts.outPath.replace(/\.json$/i, '')}.cpuprofile`;
          writeJsonOut(cpuOut, profile);
        }
      } catch {
        // Non-fatal
      } finally {
        await cdp.send('Profiler.disable').catch(() => {});
      }
    }

    let traceSummary = null;
    if (traceActive) {
      await new Promise((resolve) => {
        const tm = setTimeout(resolve, 15000);
        const onDone = () => {
          clearTimeout(tm);
          cdp.off('Tracing.tracingComplete', onDone);
          resolve();
        };
        cdp.on('Tracing.tracingComplete', onDone);
        cdp.send('Tracing.end').catch(() => {
          clearTimeout(tm);
          resolve();
        });
      });
      if (onTraceData) cdp.off('Tracing.dataCollected', onTraceData);
      traceActive = false;
      traceSummary = summarizeChromeTraceEvents(traceEvents);
    }

    let probeSnap = {};
    if (hasProbe) {
      probeSnap = (await cdp.evalVal('window.__agPerfProbe?.snapshot?.() || {}').catch(() => ({}))) || {};
    } else {
      probeSnap = (await cdp.evalVal('window.__agTempPerfFallback?.snapshot?.() || {}').catch(() => ({}))) || {};
      if (Array.isArray(probeSnap.frameDeltas)) {
        const summary = computeFramePacingSummary(probeSnap.frameDeltas);
        const workSummary = Array.isArray(probeSnap.frameDeltasWorking)
          ? computeFramePacingSummary(probeSnap.frameDeltasWorking)
          : (probeSnap.agentWorking ? summary : computeFramePacingSummary([]));
        const idleSummary = Array.isArray(probeSnap.frameDeltasIdle)
          ? computeFramePacingSummary(probeSnap.frameDeltasIdle)
          : (probeSnap.agentWorking ? computeFramePacingSummary([]) : summary);
        probeSnap.framePacing = {
          all: summary,
          working: workSummary,
          idle: idleSummary,
        };
      }
    }

    const overlayStats = await cdp.evalVal('window.__AGUsageMonitorOverlay?.getPerfStats?.() || null').catch(() => null);
    if (overlayStats && typeof overlayStats === 'object') {
      probeSnap.subsystems = probeSnap.subsystems || {};
      if (!probeSnap.subsystems['overlay.renderCapsule'] && overlayStats.pollCount > 0) {
        probeSnap.subsystems['overlay.renderCapsule'] = {
          count: overlayStats.pollCount,
          totalMs: overlayStats.totalRenderMs || 0,
          maxMs: overlayStats.maxRenderMs || 0,
          lastMs: overlayStats.lastRenderMs || 0,
        };
      }
    }

    const normalized = normalizePerfTelemetryReport({
      ...probeSnap,
      source: hasProbe ? 'cdp-attach+probe' : 'cdp-attach+fallback',
      captureMode: `cdp-${opts.durationSec}s${traceSummary ? '+trace' : ''}${topFrames.length ? '+cpu' : ''}`,
      hostLabel: opts.hostLabel,
      platform: opts.platform,
      durationMs: Date.now() - tStart,
      cdpMetrics,
      traceSummary,
      timeseries,
      topFrames,
    });

    if (opts.outPath) {
      writeJsonOut(opts.outPath, normalized);
    }
    if (opts.json) {
      console.log(JSON.stringify(normalized, null, 2));
    } else {
      console.log(`=== CDP PERF CAPTURE: ${normalized.hostLabel} (${normalized.platform}) ===`);
      console.log(
        `Source: ${normalized.source} | Route: ${normalized.routeKind} | Working: ${normalized.agentWorking} | ` +
          `GPU: ${normalized.environment.gpuRenderer || 'n/a'} (dpr=${normalized.environment.devicePixelRatio})`
      );
      console.log(
        `Frames: fps=${normalized.framePacing.all.fps} p95=${normalized.framePacing.all.p95FrameMs}ms ` +
          `max=${normalized.framePacing.all.maxFrameMs}ms jank33=${normalized.framePacing.all.jank33Count}`
      );
      console.log(
        `Composer Input: count=${normalized.inputLatency.composerAll.count} ` +
          `p95=${normalized.inputLatency.composerAll.p95DurationMs}ms ` +
          `max=${normalized.inputLatency.composerAll.maxDurationMs}ms | ` +
          `LongTasks: ${normalized.longTasks.all.count} (max ${normalized.longTasks.all.maxMs}ms)`
      );
      console.log(
        `CDP Metrics: Script=${normalized.cdpMetrics.ScriptDuration}ms Layout=${normalized.cdpMetrics.LayoutDuration}ms ` +
          `Style=${normalized.cdpMetrics.RecalcStyleDuration}ms Nodes=${normalized.cdpMetrics.NodesEnd} Heap=${normalized.cdpMetrics.JSHeapMB}MB`
      );
      if (normalized.traceSummary) {
        const mt = normalized.traceSummary.mainThreadMs;
        const cg = normalized.traceSummary.compositorAndGpuMs;
        console.log(
          `Trace (${normalized.traceSummary.eventCount} events): Layout=${mt.Layout}ms Style=${mt.UpdateLayoutTree}ms ` +
            `Paint=${mt.Paint}ms Composite=${mt.CompositeLayers}ms rAF=${mt.FireAnimationFrame}ms Raster=${cg.RasterTask}ms`
        );
      }
      if (opts.outPath) {
        console.log(`Saved report: ${opts.outPath}`);
      }
    }
  } finally {
    if (usedFallback) {
      await cdp.evalVal('window.__agTempPerfFallback?.destroy?.()').catch(() => {});
    }
    if (cpuActive) {
      await cdp.send('Profiler.stop').catch(() => {});
      await cdp.send('Profiler.disable').catch(() => {});
    }
    if (traceActive) {
      await cdp.send('Tracing.end').catch(() => {});
    }
    cdp.close();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.mode) {
    printHelp();
    process.exit(opts.help ? 0 : 1);
  }
  if (opts.mode === 'compare') {
    runCompareMode(opts);
  } else if (opts.mode === 'read-sidecar') {
    await runReadSidecarMode(opts);
  } else if (opts.mode === 'cdp') {
    await runCdpCaptureMode(opts);
  } else {
    printHelp();
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[perf-telemetry] Error:', err?.message || err);
  process.exit(1);
});
