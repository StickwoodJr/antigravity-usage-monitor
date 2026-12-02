#!/usr/bin/env node
/**
 * @fileoverview Isolated Dev Antigravity 2.0 + Simulated Windows->Ubuntu SSH Bridge
 * testing, debugging, and performance profiling harness.
 *
 * Launches:
 *   1. Two isolated mocked Antigravity `language_server` instances (`-use_mocked_data=true`)
 *      representing a local Windows desktop hub LS and a remote Ubuntu SSH LS;
 *   2. Real headless Google Chrome (`--remote-debugging-port=0`) opening both Antigravity 2.0
 *      workbenches in isolated tabs;
 *   3. `createWindowBridgeController` (`platform: 'win32'`) + `createPrismCdpHost` +
 *      `createStandaloneWebServer`, exercising local + simulated SSH endpoints end-to-end.
 *
 * Never touches `~/.gemini`, `~/.config/Antigravity`, or any host OS state, and never sends
 * chat messages. Requires Node 22+ (with global `WebSocket` / `fetch`).
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeFramePacingSummary,
  normalizePerfTelemetryReport,
  summarizeChromeTraceEvents,
} from '../shared/perf-telemetry-schema.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PANEL_DIR = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(PANEL_DIR, '..', '..');

const DEFAULT_LS_BIN =
  process.env.AG_DEV_LS_BIN ||
  path.join(os.homedir(), 'Applications', 'antigravity', 'resources', 'bin', 'language_server');
const CHROME_CANDIDATES = [
  process.env.AG_DEV_CHROME_BIN,
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

function parseCliArgs(argv) {
  const opts = {
    keepAlive: false,
    headed: false,
    keepTmp: false,
    json: false,
    screenshotsDir: '',
    profileDir: '',
    trace: false,
    perfOut: '',
    lsBin: DEFAULT_LS_BIN,
    chromeBin: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--keep-alive') opts.keepAlive = true;
    else if (arg === '--headed' || arg === '--gui') opts.headed = true;
    else if (arg === '--keep-tmp') opts.keepTmp = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--screenshots' && argv[i + 1]) opts.screenshotsDir = path.resolve(argv[++i]);
    else if (arg.startsWith('--screenshots=')) opts.screenshotsDir = path.resolve(arg.slice(14));
    else if (arg === '--profile' && argv[i + 1]) opts.profileDir = path.resolve(argv[++i]);
    else if (arg.startsWith('--profile=')) opts.profileDir = path.resolve(arg.slice(10));
    else if (arg === '--trace') opts.trace = true;
    else if (arg === '--perf-out' && argv[i + 1]) opts.perfOut = path.resolve(argv[++i]);
    else if (arg.startsWith('--perf-out=')) opts.perfOut = path.resolve(arg.slice(11));
    else if (arg === '--ls-bin' && argv[i + 1]) opts.lsBin = path.resolve(argv[++i]);
    else if (arg.startsWith('--ls-bin=')) opts.lsBin = path.resolve(arg.slice(9));
    else if (arg === '--chrome-bin' && argv[i + 1]) opts.chromeBin = path.resolve(argv[++i]);
    else if (arg.startsWith('--chrome-bin=')) opts.chromeBin = path.resolve(arg.slice(13));
  }
  if (!opts.chromeBin) {
    opts.chromeBin = CHROME_CANDIDATES.find((p) => fs.existsSync(p)) || '';
  }
  return opts;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 150, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.consoleErrors = [];
    this.exceptions = [];
    this.listeners = new Map();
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

  async connect(timeoutMs = 5000) {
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
      if (msg.method && this.listeners.size > 0) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const fn of set) {
            try {
              fn(msg.params);
            } catch {}
          }
        }
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        this.exceptions.push({
          ts: Date.now(),
          text: d?.text || '',
          description: d?.exception?.description || d?.exception?.value || '',
          url: d?.url || '',
          line: d?.lineNumber ?? null,
        });
      } else if (msg.method === 'Runtime.consoleAPICalled') {
        if (msg.params?.type === 'error' || msg.params?.type === 'warning') {
          this.consoleErrors.push({
            ts: Date.now(),
            level: msg.params.type,
            text: (msg.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' '),
          });
        }
      } else if (msg.method === 'Log.entryAdded') {
        if (msg.params?.entry?.level === 'error') {
          this.consoleErrors.push({
            ts: Date.now(),
            level: `log:${msg.params.entry.level}`,
            text: `${msg.params.entry.text || ''} (${msg.params.entry.url || ''})`,
          });
        }
      }
    });
  }

  send(method, params = {}, timeoutMs = 8000) {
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

  async evalVal(expression, { awaitPromise = true, timeoutMs = 8000 } = {}) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise,
      },
      timeoutMs
    );
    if (res?.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'Runtime.evaluate exception'
      );
    }
    return res?.result?.value;
  }

  clearLogs() {
    this.consoleErrors.length = 0;
    this.exceptions.length = 0;
  }

  close() {
    for (const [, p] of this.pending.entries()) {
      clearTimeout(p.tm);
      p.reject(new Error('CDP closed'));
    }
    this.pending.clear();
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

function diffMetrics(before, after) {
  const keys = [
    'TaskDuration',
    'ScriptDuration',
    'LayoutDuration',
    'RecalcStyleDuration',
    'LayoutCount',
    'RecalcStyleCount',
    'V8CompileDuration',
  ];
  const out = {};
  for (const k of keys) {
    const delta = (after[k] || 0) - (before[k] || 0);
    out[k] = k.endsWith('Duration') ? Number((delta * 1000).toFixed(2)) : Math.round(delta);
  }
  out.NodesEnd = Math.round(after.Nodes || 0);
  out.JSHeapMB = Number(((after.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2));
  return out;
}

function logStep(opts, msg) {
  if (!opts?.json) {
    process.stderr.write(`[harness] ${msg}\n`);
  }
}

const HARNESS_STREAM_DOM_EXPR = `new Promise((resolve) => {
  const host = document.querySelector('.agy-home') || document.body;
  const box = document.createElement('div');
  box.setAttribute('data-ag-harness-stream', '1');
  box.style.cssText = 'position:fixed;right:12px;bottom:12px;width:260px;max-height:120px;overflow:hidden;pointer-events:none;opacity:0.01;z-index:1;';
  host.appendChild(box);
  let tick = 0;
  const timer = setInterval(() => {
    tick += 1;
    const p = document.createElement('span');
    p.textContent = 'token_' + tick + ' ';
    box.appendChild(p);
    if (tick >= 48) {
      clearInterval(timer);
      box.remove();
      resolve(true);
    }
  }, 24);
})`;

async function harnessFocusComposer(cdp) {
  return Boolean(
    await cdp
      .evalVal(`(() => {
        const box = document.querySelector('[data-testid="agent-input-box"]');
        const el =
          box?.querySelector('[contenteditable="true"], textarea') ||
          document.querySelector('textarea, [contenteditable="true"]');
        if (!el) return false;
        el.focus();
        return document.activeElement === el || el.contains(document.activeElement);
      })()`)
      .catch(() => false)
  );
}

async function harnessClearComposer(cdp) {
  await cdp
    .send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      modifiers: 2,
      commands: ['selectAll'],
    })
    .catch(() => {});
  await cdp
    .send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 })
    .catch(() => {});
  await cdp
    .send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 })
    .catch(() => {});
  await cdp
    .send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 })
    .catch(() => {});
}

async function harnessTypeKeystrokes(cdp, count, { spacingMs = 28, withPointer = false } = {}) {
  const chars = 'performance probe typing ';
  for (let i = 0; i < count; i += 1) {
    const ch = chars[i % chars.length];
    await cdp
      .send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch }, 1500)
      .catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }, 1500).catch(() => {});
    if (withPointer) {
      const t = i / Math.max(1, count - 1);
      await cdp
        .send(
          'Input.dispatchMouseEvent',
          {
            type: 'mouseMoved',
            x: Math.round(300 + Math.sin(t * Math.PI * 2) * 300 + 300),
            y: Math.round(200 + Math.cos(t * Math.PI * 3) * 200 + 200),
            button: 'none',
          },
          1500
        )
        .catch(() => {});
    }
    await new Promise((r) => setTimeout(r, spacingMs));
  }
}

function summarizeHarnessComposerEvents(events) {
  const list = Array.isArray(events) ? events : [];
  const durs = list.map((e) => Number(e?.d || 0)).sort((a, b) => a - b);
  const max = (k) => Number(Math.max(0, ...list.map((e) => Number(e?.[k] || 0))).toFixed(2));
  return {
    count: list.length,
    p95DurationMs: durs.length ? Number(durs[Math.floor((durs.length - 1) * 0.95)].toFixed(2)) : 0,
    maxDurationMs: durs.length ? Number(durs[durs.length - 1].toFixed(2)) : 0,
    maxInputDelayMs: max('inD'),
    maxProcessingMs: max('proc'),
    maxPresentationDelayMs: max('pres'),
  };
}

async function runPerfWorkload(cdp, kind, opts = null) {
  logStep(opts, `  perf workload: ${kind}`);
  await cdp.evalVal(`(() => {
    window.__agHarnessLongTasks = { count: 0, maxMs: 0, totalMs: 0 };
    if (!window.__agHarnessLtObs && typeof PerformanceObserver === 'function') {
      try {
        window.__agHarnessLtObs = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            const s = window.__agHarnessLongTasks;
            s.count += 1;
            s.totalMs += e.duration;
            if (e.duration > s.maxMs) s.maxMs = e.duration;
          }
        });
        window.__agHarnessLtObs.observe({ entryTypes: ['longtask'] });
      } catch {}
    }
    try { window.__agHarnessFrameStop?.(); } catch {}
    window.__agHarnessFrames = [];
    let stopped = false;
    let last = 0;
    let rafId = 0;
    const tick = (ts) => {
      if (stopped) return;
      if (last > 0) window.__agHarnessFrames.push(ts - last);
      last = ts;
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    window.__agHarnessFrameStop = () => {
      stopped = true;
      cancelAnimationFrame(rafId);
      window.__agHarnessFrameStop = null;
    };
    try { window.__agHarnessEvObs?.disconnect?.(); } catch {}
    window.__agHarnessComposerEvents = [];
    if (typeof PerformanceObserver === 'function') {
      try {
        window.__agHarnessEvObs = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            if (/^(keydown|keyup|input|beforeinput)$/.test(e.name || '')) {
              window.__agHarnessComposerEvents.push({
                d: e.duration,
                inD: Math.max(0, e.processingStart - e.startTime),
                proc: Math.max(0, e.processingEnd - e.processingStart),
                pres: Math.max(0, e.startTime + e.duration - e.processingEnd),
              });
            }
          }
        });
        window.__agHarnessEvObs.observe({ type: 'event', durationThreshold: 16, buffered: false });
      } catch {}
    }
    return true;
  })()`, { timeoutMs: 15000 });

  const before = metricsArrayToMap((await cdp.send('Performance.getMetrics', {}, 15000)).metrics);
  let composerFocused = null;

  if (kind === 'idle') {
    await new Promise((r) => setTimeout(r, 1200));
  } else if (kind === 'pointerSweep') {
    const steps = 60;
    for (let i = 0; i < steps; i += 1) {
      const t = i / (steps - 1);
      const x = Math.round(180 + Math.sin(t * Math.PI * 2) * 420 + 420);
      const y = Math.round(140 + Math.cos(t * Math.PI * 3) * 260 + 260);
      await Promise.race([
        cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x,
          y,
          button: 'none',
        }, 1500),
        new Promise((r) => setTimeout(r, 1500)),
      ]);
      await new Promise((r) => setTimeout(r, 16));
    }
  } else if (kind === 'streamDom') {
    await cdp.evalVal(`new Promise((resolve) => {
      const host = document.querySelector('.agy-home') || document.body;
      const box = document.createElement('div');
      box.setAttribute('data-ag-harness-stream', '1');
      box.style.cssText = 'position:fixed;right:12px;bottom:12px;width:260px;max-height:120px;overflow:hidden;pointer-events:none;opacity:0.01;z-index:1;';
      host.appendChild(box);
      let tick = 0;
      const timer = setInterval(() => {
        tick += 1;
        const p = document.createElement('span');
        p.textContent = 'token_' + tick + ' ';
        box.appendChild(p);
        if (tick >= 48) {
          clearInterval(timer);
          box.remove();
          resolve(true);
        }
      }, 24);
    })`, { timeoutMs: 25000 });
  } else if (kind === 'composerTyping') {
    composerFocused = await harnessFocusComposer(cdp);
    if (composerFocused) {
      await harnessTypeKeystrokes(cdp, 40, { spacingMs: 28 });
      await harnessClearComposer(cdp);
    } else {
      await new Promise((r) => setTimeout(r, 1200));
    }
  } else if (kind === 'workingWithTyping') {
    await cdp.evalVal('window.__agPerfProbe?.setAgentWorking?.(true)').catch(() => {});
    composerFocused = await harnessFocusComposer(cdp);
    try {
      const runInput = async () => {
        if (composerFocused) {
          await harnessTypeKeystrokes(cdp, 40, { spacingMs: 28, withPointer: true });
          await harnessClearComposer(cdp);
        } else {
          for (let i = 0; i < 40; i += 1) {
            await cdp
              .send(
                'Input.dispatchMouseEvent',
                {
                  type: 'mouseMoved',
                  x: 200 + i * 15,
                  y: 200 + (i % 10) * 20,
                  button: 'none',
                },
                1500
              )
              .catch(() => {});
            await new Promise((r) => setTimeout(r, 28));
          }
        }
      };
      await Promise.all([
        cdp.evalVal(HARNESS_STREAM_DOM_EXPR, { timeoutMs: 30000 }),
        runInput(),
      ]);
    } finally {
      await cdp.evalVal('window.__agPerfProbe?.setAgentWorking?.(false)', { timeoutMs: 15000 }).catch(() => {});
    }
  }

  const after = metricsArrayToMap((await cdp.send('Performance.getMetrics', {}, 15000)).metrics);
  const longTasks = await cdp.evalVal('window.__agHarnessLongTasks', { timeoutMs: 15000 });
  const sampled = await cdp.evalVal(`(() => {
    try { window.__agHarnessFrameStop?.(); } catch {}
    try { window.__agHarnessEvObs?.disconnect?.(); } catch {}
    return {
      frames: Array.isArray(window.__agHarnessFrames) ? window.__agHarnessFrames.slice(0, 2000) : [],
      events: Array.isArray(window.__agHarnessComposerEvents) ? window.__agHarnessComposerEvents.slice(0, 2000) : [],
    };
  })()`, { timeoutMs: 15000 }).catch(() => ({ frames: [], events: [] }));
  return {
    ...diffMetrics(before, after),
    longTasksCount: Number(longTasks?.count || 0),
    longTasksMaxMs: Number((longTasks?.maxMs || 0).toFixed(2)),
    longTasksTotalMs: Number((longTasks?.totalMs || 0).toFixed(2)),
    framePacing: computeFramePacingSummary(sampled?.frames || []),
    composerInput: summarizeHarnessComposerEvents(sampled?.events || []),
    ...(composerFocused === null ? {} : { composerFocused: Boolean(composerFocused) }),
  };
}

function medianNumber(values) {
  const nums = (Array.isArray(values) ? values : [])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  if (nums.length === 0) return 0;
  const mid = Math.floor(nums.length / 2);
  const raw = nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  return Number(raw.toFixed(2));
}

async function runPerfWorkloadMedian(cdp, kind, opts = null, runs = 3) {
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    samples.push(await runPerfWorkload(cdp, kind, opts));
    if (i < runs - 1) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  const out = {};
  const keys = Object.keys(samples[0] || {});
  for (const k of keys) {
    if (typeof samples[0][k] === 'number') {
      out[k] = medianNumber(samples.map((s) => s[k]));
    }
  }
  out.samples = samples;
  const byP95 = [...samples].sort(
    (a, b) => Number(a.framePacing?.p95FrameMs || 0) - Number(b.framePacing?.p95FrameMs || 0)
  );
  const medianSample = byP95[Math.floor((byP95.length - 1) / 2)] || {};
  if (medianSample.framePacing) out.framePacing = medianSample.framePacing;
  if (medianSample.composerInput) out.composerInput = medianSample.composerInput;
  if (typeof samples[0]?.composerFocused === 'boolean') {
    out.composerFocused = samples.every((s) => s.composerFocused !== false);
  }
  return out;
}

async function runPerfSuite(cdp, opts = null, runs = 3) {
  const typingRuns = Math.max(1, Math.min(runs, 2));
  return {
    idle: await runPerfWorkloadMedian(cdp, 'idle', opts, runs),
    pointerSweep: await runPerfWorkloadMedian(cdp, 'pointerSweep', opts, runs),
    streamDom: await runPerfWorkloadMedian(cdp, 'streamDom', opts, runs),
    composerTyping: await runPerfWorkloadMedian(cdp, 'composerTyping', opts, typingRuns),
    workingWithTyping: await runPerfWorkloadMedian(cdp, 'workingWithTyping', opts, typingRuns),
  };
}

async function captureWorkloadTrace(cdp, kind, opts) {
  logStep(opts, `  Chrome tracing workload: ${kind}`);
  const events = [];
  const onData = (params) => {
    const vals = Array.isArray(params?.value) ? params.value : [];
    for (const ev of vals) {
      if (events.length < 250000) events.push(ev);
    }
  };
  cdp.on('Tracing.dataCollected', onData);
  try {
    await cdp.send(
      'Tracing.start',
      {
        categories:
          'devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.frame,blink.user_timing,v8.execute,gpu,cc',
        transferMode: 'ReportEvents',
      },
      15000
    );
    try {
      await runPerfWorkload(cdp, kind, opts);
    } finally {
      await new Promise((resolve) => {
        const tm = setTimeout(resolve, 25000);
        const onDone = () => {
          clearTimeout(tm);
          cdp.off('Tracing.tracingComplete', onDone);
          resolve();
        };
        cdp.on('Tracing.tracingComplete', onDone);
        cdp.send('Tracing.end', {}, 25000).catch(() => {
          clearTimeout(tm);
          resolve();
        });
      });
    }
  } finally {
    cdp.off('Tracing.dataCollected', onData);
  }
  if (opts?.profileDir) {
    try {
      fs.writeFileSync(path.join(opts.profileDir, `${kind}.trace.json`), JSON.stringify({ traceEvents: events }));
    } catch {}
  }
  return summarizeChromeTraceEvents(events);
}

function extractLineSnippet(sourceText, lineNum, colNum, maxLen = 200) {
  if (!sourceText || typeof lineNum !== 'number' || lineNum < 0) return '';
  const lines = sourceText.split(/\r?\n/);
  if (lineNum >= lines.length) return '';
  const rawLine = lines[lineNum] || '';
  if (rawLine.length <= maxLen) {
    return rawLine.trim().slice(0, maxLen);
  }
  const col = Math.max(0, Number(colNum) || 0);
  const start = Math.max(0, col - 60);
  return rawLine.slice(start, start + maxLen).trim().slice(0, maxLen);
}

function extractFirstLineSnippet(sourceText, maxLen = 160) {
  if (!sourceText) return '';
  const lines = sourceText.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed) return trimmed.slice(0, maxLen);
  }
  return '';
}

async function captureWorkloadCpuProfile(cdp, kind, opts, scriptSourceCache = new Map()) {
  logStep(opts, `  CPU profiling workload: ${kind}`);
  await cdp.send('Profiler.enable', {}, 15000);
  await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
  await cdp.send('Profiler.start');
  try {
    await runPerfWorkload(cdp, kind, opts);
  } catch (err) {
    await cdp.send('Profiler.stop', {}, 20000).catch(() => {});
    await cdp.send('Profiler.disable').catch(() => {});
    throw err;
  }
  const { profile } = await cdp.send('Profiler.stop', {}, 20000);
  await cdp.send('Profiler.disable').catch(() => {});

  const cpuprofilePath = path.join(opts.profileDir, `${kind}.cpuprofile`);
  fs.writeFileSync(cpuprofilePath, JSON.stringify(profile));

  const nodeMap = new Map();
  for (const node of Array.isArray(profile?.nodes) ? profile.nodes : []) {
    nodeMap.set(node.id, node);
  }

  const samples = Array.isArray(profile?.samples) ? profile.samples : [];
  const timeDeltas = Array.isArray(profile?.timeDeltas) ? profile.timeDeltas : [];

  let totalSampledUs = 0;
  let idleUs = 0;
  let programUs = 0;
  let gcUs = 0;
  const frameMap = new Map();
  const scriptMap = new Map();

  for (let i = 0; i < samples.length; i += 1) {
    const node = nodeMap.get(samples[i]);
    const cf = node?.callFrame;
    if (!cf) continue;
    const dtUs = Math.max(0, Number(timeDeltas[i] || 0));
    totalSampledUs += dtUs;
    const fnName = String(cf.functionName || '(anonymous)');
    const scriptId = String(cf.scriptId || '0');
    const url = String(cf.url || '');
    const line = Number.isFinite(Number(cf.lineNumber)) ? Number(cf.lineNumber) : -1;
    const col = Number.isFinite(Number(cf.columnNumber)) ? Number(cf.columnNumber) : -1;

    if (fnName === '(idle)') {
      idleUs += dtUs;
      continue;
    }
    if (fnName === '(root)') continue;
    if (fnName === '(program)') programUs += dtUs;
    else if (fnName === '(garbage collector)') gcUs += dtUs;

    const frameKey = `${scriptId}:${line}:${col}:${fnName}`;
    let fb = frameMap.get(frameKey);
    if (!fb) {
      fb = { selfUs: 0, functionName: fnName, url, scriptId, line, col, sampleCount: 0 };
      frameMap.set(frameKey, fb);
    }
    fb.selfUs += dtUs;
    fb.sampleCount += 1;

    const scriptKey = `${scriptId}:${url}`;
    let sb = scriptMap.get(scriptKey);
    if (!sb) {
      sb = { scriptId, url, selfUs: 0, sampleCount: 0 };
      scriptMap.set(scriptKey, sb);
    }
    sb.selfUs += dtUs;
    sb.sampleCount += 1;
  }

  const topFramesRaw = Array.from(frameMap.values())
    .sort((a, b) => b.selfUs - a.selfUs)
    .slice(0, 30);
  const scriptTotalsRaw = Array.from(scriptMap.values()).sort((a, b) => b.selfUs - a.selfUs);

  const scriptIdsToFetch = new Set();
  for (const f of topFramesRaw) {
    if (f.scriptId && f.scriptId !== '0' && !f.url) scriptIdsToFetch.add(f.scriptId);
  }
  for (const s of scriptTotalsRaw.slice(0, 20)) {
    if (s.scriptId && s.scriptId !== '0' && !s.url) scriptIdsToFetch.add(s.scriptId);
  }

  if (scriptIdsToFetch.size > 0) {
    try {
      await cdp.send('Debugger.enable', {}, 15000);
      for (const sid of scriptIdsToFetch) {
        if (scriptSourceCache.has(sid)) continue;
        try {
          const res = await cdp.send('Debugger.getScriptSource', { scriptId: sid }, 15000);
          scriptSourceCache.set(sid, String(res?.scriptSource || ''));
        } catch {
          scriptSourceCache.set(sid, '');
        }
      }
    } catch {
      // Debugger attach can fail if target navigated; snippets will remain empty.
    } finally {
      await cdp.send('Debugger.disable').catch(() => {});
    }
  }

  const topFrames = topFramesRaw.map((f) => ({
    selfMs: Number((f.selfUs / 1000).toFixed(2)),
    functionName: f.functionName,
    url: f.url,
    scriptId: f.scriptId,
    line: f.line,
    col: f.col,
    snippet: extractLineSnippet(scriptSourceCache.get(f.scriptId) || '', f.line, f.col, 200),
  }));

  const scriptTotals = scriptTotalsRaw.map((s) => ({
    scriptId: s.scriptId,
    url: s.url,
    selfMs: Number((s.selfUs / 1000).toFixed(2)),
    sampleCount: s.sampleCount,
    firstLineSnippet: extractFirstLineSnippet(scriptSourceCache.get(s.scriptId) || '', 160),
  }));

  const meta = {
    totalSampledMs: Number((totalSampledUs / 1000).toFixed(2)),
    idleMs: Number((idleUs / 1000).toFixed(2)),
    programMs: Number((programUs / 1000).toFixed(2)),
    gcMs: Number((gcUs / 1000).toFixed(2)),
    jsActiveMs: Number(((totalSampledUs - idleUs - programUs - gcUs) / 1000).toFixed(2)),
  };

  const topJsonPath = path.join(opts.profileDir, `${kind}-top.json`);
  fs.writeFileSync(topJsonPath, JSON.stringify({ kind, meta, scriptTotals, topFrames }, null, 2));

  return {
    cpuprofilePath,
    topJsonPath,
    meta,
    top5: topFrames.slice(0, 5),
    topScripts: scriptTotals.slice(0, 8),
  };
}

async function killProcessTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  try {
    proc.kill('SIGTERM');
  } catch {}
  const deadline = Date.now() + 1500;
  while (proc.exitCode === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (proc.exitCode === null) {
    try {
      proc.kill('SIGKILL');
    } catch {}
  }
}

function buildPageInitScript(csrf, { sshHost = '', sidecarPort = 0 } = {}) {
  const sshMerge = sshHost
    ? `, isSsh: true, isRemote: true, sshHost: ${JSON.stringify(sshHost)}, connectionType: 'ssh'`
    : '';
  const titleCode = sshHost
    ? `document.addEventListener('DOMContentLoaded', () => {
        if (!document.title.includes('[SSH:')) {
          document.title = (document.title || 'Antigravity') + ' [SSH: ' + ${JSON.stringify(sshHost)} + ']';
        }
      });`
    : '';
  return `(() => {
    try { localStorage.setItem('agy_session_csrf_token', ${JSON.stringify(csrf)}); } catch {}
    let _appCfg;
    Object.defineProperty(window, '__APP_CONFIG__', {
      configurable: true,
      enumerable: true,
      get() { return _appCfg; },
      set(val) {
        _appCfg = val && typeof val === 'object' ? { ...val, csrfToken: ${JSON.stringify(csrf)}${sshMerge} } : val;
      },
    });
    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      const addFlags = (json) => {
        const base = json && typeof json === 'object' ? { ...json } : {};
        const cfg = base.experimentConfig && typeof base.experimentConfig === 'object' ? base.experimentConfig : {};
        const exps = Array.isArray(cfg.experiments) ? [...cfg.experiments] : [];
        for (const key of ['enable-sidecars', 'enable-ui-sidecars']) {
          const idx = exps.findIndex((e) => e && e.keyString === key);
          if (idx >= 0) {
            exps[idx] = { ...exps[idx], disabled: false };
          } else {
            exps.push({ keyString: key, disabled: false });
          }
        }
        base.experimentConfig = { ...cfg, experiments: exps };
        return base;
      };
      window.fetch = async function (input, init) {
        const res = await origFetch.apply(this, arguments);
        try {
          const url = typeof input === 'string' ? input : input?.url || '';
          if (url.includes('GetMendelFlags') && res.ok) {
            const ct = (res.headers.get('content-type') || '').toLowerCase();
            if (ct.includes('grpc-web+json')) {
              const buf = new Uint8Array(await res.clone().arrayBuffer());
              let dataJson = {};
              const trailingFrames = [];
              let off = 0;
              while (off + 5 <= buf.length) {
                const flag = buf[off];
                const len = (((buf[off + 1] << 24) | (buf[off + 2] << 16) | (buf[off + 3] << 8) | buf[off + 4]) >>> 0);
                if (off + 5 + len > buf.length) break;
                const frame = buf.slice(off, off + 5 + len);
                const payload = buf.slice(off + 5, off + 5 + len);
                if ((flag & 0x80) === 0) {
                  try {
                    const parsed = JSON.parse(new TextDecoder().decode(payload));
                    if (parsed && typeof parsed === 'object') dataJson = parsed;
                  } catch {}
                } else {
                  trailingFrames.push(frame);
                }
                off += 5 + len;
              }
              const updatedBytes = new TextEncoder().encode(JSON.stringify(addFlags(dataJson)));
              if (trailingFrames.length === 0) {
                const trPayload = new TextEncoder().encode('grpc-status: 0\\r\\n');
                const trFrame = new Uint8Array(5 + trPayload.length);
                const trLen = trPayload.length >>> 0;
                trFrame[0] = 0x80;
                trFrame[1] = (trLen >>> 24) & 0xff;
                trFrame[2] = (trLen >>> 16) & 0xff;
                trFrame[3] = (trLen >>> 8) & 0xff;
                trFrame[4] = trLen & 0xff;
                trFrame.set(trPayload, 5);
                trailingFrames.push(trFrame);
              }
              const trailerTotal = trailingFrames.reduce((acc, f) => acc + f.length, 0);
              const out = new Uint8Array(5 + updatedBytes.length + trailerTotal);
              const dLen = updatedBytes.length >>> 0;
              out[0] = 0x00;
              out[1] = (dLen >>> 24) & 0xff;
              out[2] = (dLen >>> 16) & 0xff;
              out[3] = (dLen >>> 8) & 0xff;
              out[4] = dLen & 0xff;
              out.set(updatedBytes, 5);
              let pos = 5 + updatedBytes.length;
              for (const tr of trailingFrames) {
                out.set(tr, pos);
                pos += tr.length;
              }
              const headers = new Headers(res.headers);
              headers.delete('content-length');
              headers.delete('content-encoding');
              return new Response(out, {
                status: res.status,
                statusText: res.statusText,
                headers,
              });
            }
            const clone = res.clone();
            const json = await clone.json().catch(() => null);
            if (json && typeof json === 'object') {
              const updated = addFlags(json);
              const headers = new Headers(res.headers);
              headers.delete('content-length');
              headers.delete('content-encoding');
              headers.set('content-type', 'application/json');
              return new Response(JSON.stringify(updated), {
                status: res.status,
                statusText: res.statusText,
                headers,
              });
            }
          }
          const scPort = ${Number(sidecarPort) || 0};
          if (scPort > 0 && url.includes('SubscribeToSidecars') && res.ok) {
            try { res.body?.cancel?.().catch?.(() => {}); } catch {}
            const payload = {
              sidecars: [
                {
                  sidecarId: 'usage-monitor/panel',
                  config: {
                    command: 'node',
                    restartPolicy: 'always',
                    args: ['main.mjs'],
                    description: 'Real-time monitor for generation speed, TTFT, context usage, quotas, and historical token usage.',
                    hasWebUi: true,
                    displayName: 'Usage Monitor',
                    uiConfig: {
                      displayName: 'Usage Monitor',
                      views: [
                        {
                          entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
                          path: '/',
                          title: 'Usage Monitor',
                        },
                      ],
                    },
                  },
                  status: 'SIDECAR_STATUS_RUNNING',
                  startTimeMs: String(Date.now()),
                  webPort: scPort,
                  baseUrl: 'http://127.0.0.1:' + scPort,
                  userConfig: { enabled: true },
                },
              ],
            };
            const bytes = new TextEncoder().encode(JSON.stringify(payload));
            const frame = new Uint8Array(5 + bytes.length);
            const len = bytes.length >>> 0;
            frame[0] = 0x00;
            frame[1] = (len >>> 24) & 0xff;
            frame[2] = (len >>> 16) & 0xff;
            frame[3] = (len >>> 8) & 0xff;
            frame[4] = len & 0xff;
            frame.set(bytes, 5);
            const sig = init && init.signal ? init.signal : null;
            const stream = new ReadableStream({
              start(controller) {
                try { controller.enqueue(frame); } catch {}
                if (sig) {
                  if (sig.aborted) {
                    try { controller.close(); } catch {}
                  } else {
                    sig.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
                  }
                }
              },
            });
            const headers = new Headers(res.headers);
            headers.delete('content-length');
            headers.delete('content-encoding');
            headers.set('content-type', 'application/grpc-web+json');
            return new Response(stream, {
              status: 200,
              statusText: 'OK',
              headers,
            });
          }
        } catch {}
        return res;
      };
    }
    ${titleCode}
  })();`;
}

async function inspectWorkbenchTab(cdp, { clickSettings = false, screenshotDir = '', screenshotPrefix = '' } = {}) {
  const baseState = await cdp.evalVal(`(() => {
    const html = document.documentElement;
    const bridge = window.__AGUsageMonitorBridge;
    const overlay = window.__AGUsageMonitorOverlay;
    const prism = window.__agPrism || window.__agClaudeStyle;
    const overlayHost = document.querySelector('#ag-usage-monitor-capsule, .wm-capsule-host');
    const capsuleBtn = overlayHost?.shadowRoot?.querySelector?.('button.wm-capsule-btn, .wm-capsule-btn');
    const capsuleRect = capsuleBtn?.getBoundingClientRect?.() || overlayHost?.getBoundingClientRect?.() || null;
    const homePanel = document.querySelector('.ag-cs-home-panel');
    const homeRect = homePanel?.getBoundingClientRect?.() || null;
    const prismCss = document.getElementById('ag-prism-css');
    const effortSlider = window.__agPrismEffortSlider;
    const effortDom = document.querySelector('.ces-ag-section, .ces-root, [data-ces-effort-row="true"]:not([data-testid="orchestrator-effort-bar"])');
    const omniInst = window.__agPrismOmni;
    const omniStyle = document.getElementById('ag-prism-omni-css');
    const omniDom = document.querySelector('.ag-omni-menu, .ag-prism-omni-menu, [data-ag-prism-omni-owned="1"], .ag-omni-autolink');
    const prismAttrs = {};
    for (const a of Array.from(html.attributes)) {
      if (a.name.startsWith('data-ag-')) prismAttrs[a.name] = a.value;
    }
    return {
      href: location.href,
      title: document.title,
      hasAgyHome: Boolean(document.querySelector('.agy-home')),
      hasTitlebar: Boolean(document.querySelector('[class*="titlebar"], [data-testid="pane-titlebar-toolbar"]')),
      hasInputBox: Boolean(document.querySelector('[data-testid="agent-input-box"]')),
      bridge: bridge ? {
        port: bridge.port,
        hasToken: Boolean(bridge.token),
        platform: bridge.platform,
        mountMode: bridge.mountMode,
        endpointId: bridge.endpointId,
        isRemoteEndpoint: Boolean(bridge.isRemoteEndpoint),
        endpointLabel: bridge.endpointLabel || '',
      } : null,
      overlay: overlay ? {
        alive: Boolean(overlay.ensureAlive?.()),
        dockKind: String(overlay.getDockKind?.() || ''),
        mountMode: String(overlay.getMountMode?.() || ''),
        bundleVersion: String(overlay.bundleVersion || ''),
        hostCount: document.querySelectorAll('#ag-usage-monitor-capsule, .wm-capsule-host').length,
        capsuleVisible: Boolean(capsuleRect && capsuleRect.width > 0 && capsuleRect.height > 0),
        capsuleText: String((capsuleBtn?.textContent || '')).replace(/\\s+/g, ' ').trim().slice(0, 140),
      } : null,
      prism: {
        mounted: Boolean(prism),
        version: prism?.version || null,
        codeHash: prism?.codeHash || null,
        hasStyleTag: Boolean(prismCss),
        perfStats: prism?.perfStats || prism?.getPerfStats?.() || null,
        attrs: prismAttrs,
      },
      homeStudio: {
        mounted: Boolean(homePanel),
        visible: Boolean(homeRect && homeRect.width > 0 && homeRect.height > 0),
        textSample: String(homePanel?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 260),
      },
      effortSlider: {
        globalPresent: Boolean(effortSlider),
        domMounted: Boolean(effortDom),
      },
      omni: {
        globalPresent: Boolean(omniInst),
        styleMounted: Boolean(omniStyle),
        domMounted: Boolean(omniDom),
      },
    };
  })()`);

  let homeRpcCheck = null;
  try {
    homeRpcCheck = await cdp.evalVal(`(async () => {
      if (typeof window.__agPrismHomeCall !== 'function') return { available: false };
      const reqId = 'harness_' + Date.now();
      return await new Promise((resolve) => {
        const tm = setTimeout(() => resolve({ available: true, timeout: true }), 4000);
        const prev = window.__agPrismHomeResolve;
        window.__agPrismHomeResolve = (id, res) => {
          if (id === reqId) {
            clearTimeout(tm);
            window.__agPrismHomeResolve = prev;
            resolve({ available: true, ok: Boolean(res?.ok), endpointId: res?.endpoint?.id ?? null, sessions: res?.rollup?.sessions ?? null, tokens: res?.rollup?.tokens ?? null, quotaGroups: res?.quotas?.groups?.length ?? 0, error: res?.error || null });
          } else if (typeof prev === 'function') {
            prev(id, res);
          }
        };
        window.__agPrismHomeCall(JSON.stringify({ id: reqId, input: { range: 'all' } }));
      });
    })()`);
  } catch (err) {
    homeRpcCheck = { error: err.message };
  }

  let settingsAudit = null;
  if (clickSettings) {
    try {
      const clicked = await cdp.evalVal(`(() => {
        const btn = document.querySelector('[data-testid="settings-button"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      if (clicked) {
        await new Promise((r) => setTimeout(r, 1500));
        settingsAudit = await cdp.evalVal(`(() => {
          const dlg = document.querySelector('[role="dialog"]');
          const sec = document.getElementById('ag-cs-settings-sec');
          const secRect = sec?.getBoundingClientRect?.() || null;
          return {
            dialogOpen: Boolean(dlg),
            dialogTitle: String(dlg?.querySelector?.('h2')?.textContent || '').trim(),
            prismSettingsMounted: Boolean(sec),
            prismSettingsVisible: Boolean(secRect && secRect.width > 0 && secRect.height > 0),
            prismSectionTextSample: String(sec?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 200),
          };
        })()`);
        if (screenshotDir && screenshotPrefix) {
          const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(
            path.join(screenshotDir, `${screenshotPrefix}-settings.png`),
            Buffer.from(shot.data, 'base64')
          );
        }
        try {
          const appearanceClicked = await cdp.evalVal(`(() => {
            const dlg = document.querySelector('[role="dialog"]');
            if (!dlg) return false;
            const preferred = Array.from(dlg.querySelectorAll('button, [role="tab"], [role="button"], [role="menuitem"], a'));
            const isVisible = (el) => {
              const r = el.getBoundingClientRect?.();
              return Boolean(r && r.width > 0 && r.height > 0);
            };
            let target = preferred.find((el) => (el.textContent || '').trim() === 'Appearance' && isVisible(el));
            if (!target) {
              target = Array.from(dlg.querySelectorAll('*')).find((el) => {
                if ((el.textContent || '').trim() !== 'Appearance' || !isVisible(el)) return false;
                return !Array.from(el.children).some((ch) => (ch.textContent || '').trim() === 'Appearance');
              });
            }
            if (!target) return false;
            target.click();
            return true;
          })()`);
          if (appearanceClicked) {
            await new Promise((r) => setTimeout(r, 1000));
          }
          const appearanceState = await cdp.evalVal(`(async () => {
            const sec = document.getElementById('ag-cs-settings-sec');
            if (sec) {
              sec.scrollIntoView({ block: 'center', behavior: 'instant' });
              await new Promise((r) => setTimeout(r, 150));
            }
            const secRect = sec?.getBoundingClientRect?.() || null;
            return {
              prismSettingsMountedAfterAppearance: Boolean(sec),
              prismSettingsVisibleAfterAppearance: Boolean(secRect && secRect.width > 0 && secRect.height > 0),
              prismSectionTextSampleAfterAppearance: String(sec?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 200),
            };
          })()`);
          settingsAudit = {
            ...settingsAudit,
            appearanceClicked: Boolean(appearanceClicked),
            ...appearanceState,
          };
          if (screenshotDir && screenshotPrefix) {
            const shotApp = await cdp.send('Page.captureScreenshot', { format: 'png' });
            fs.writeFileSync(
              path.join(screenshotDir, `${screenshotPrefix}-settings-appearance.png`),
              Buffer.from(shotApp.data, 'base64')
            );
          }
        } catch (err) {
          settingsAudit = {
            ...settingsAudit,
            appearanceClicked: false,
            appearanceError: err.message,
          };
        }
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await new Promise((r) => setTimeout(r, 400));
      }
    } catch (err) {
      settingsAudit = { error: err.message };
    }
  }

  if (screenshotDir && screenshotPrefix) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(
      path.join(screenshotDir, `${screenshotPrefix}-home.png`),
      Buffer.from(shot.data, 'base64')
    );
  }

  return {
    ...baseState,
    homeRpcCheck,
    ...(settingsAudit ? { settingsAudit } : {}),
    consoleErrors: [...cdp.consoleErrors],
    exceptions: [...cdp.exceptions],
  };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.lsBin)) {
    throw new Error(`Antigravity language_server binary not found: ${opts.lsBin}`);
  }
  if (!opts.chromeBin || !fs.existsSync(opts.chromeBin)) {
    throw new Error('Google Chrome / Chromium binary not found (set --chrome-bin or AG_DEV_CHROME_BIN)');
  }
  if (opts.screenshotsDir) {
    fs.mkdirSync(opts.screenshotsDir, { recursive: true });
  }
  if (opts.profileDir) {
    fs.mkdirSync(opts.profileDir, { recursive: true });
  }

  const origDisplay = process.env.DISPLAY || ':0';
  const origXauthority =
    process.env.XAUTHORITY ||
    (fs.existsSync('/run/user/1000/gdm/Xauthority') ? '/run/user/1000/gdm/Xauthority' : '');
  const origUsername = os.userInfo().username;

  function buildSanitizedBaseEnv(overrides = {}) {
    const clean = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (k.startsWith('ANTIGRAVITY_') || k.startsWith('USAGE_MONITOR_')) continue;
      clean[k] = v;
    }
    return { ...clean, ...overrides };
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-dev-harness-'));
  const dirs = {
    homeWin: path.join(tmpRoot, 'home-win'),
    cfgWin: path.join(tmpRoot, 'cfg-win'),
    homeSsh: path.join(tmpRoot, 'home-ssh'),
    cfgSsh: path.join(tmpRoot, 'cfg-ssh'),
    geminiWin: path.join(tmpRoot, 'gemini-win'),
    geminiSsh: path.join(tmpRoot, 'gemini-ssh'),
    chrome: path.join(tmpRoot, 'chrome'),
    umData: path.join(tmpRoot, 'um-data'),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(path.join(dirs.geminiWin, 'config', 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(dirs.geminiSsh, 'config', 'plugins'), { recursive: true });
  fs.symlinkSync(REPO_ROOT, path.join(dirs.geminiWin, 'config', 'plugins', 'usage-monitor'));
  fs.symlinkSync(REPO_ROOT, path.join(dirs.geminiSsh, 'config', 'plugins', 'usage-monitor'));

  const [winHttp, winHttps, sshHttp, sshHttps] = await Promise.all([
    getFreePort(),
    getFreePort(),
    getFreePort(),
    getFreePort(),
  ]);

  const WIN_CSRF = 'dev-win-local-token';
  const SSH_CSRF = 'dev-ubuntu-remote-token';

  const procs = [];
  const cdps = [];
  const sidecarPorts = {};
  let bridgeController = null;
  let prismHost = null;
  let standaloneServer = null;

  const spawnLs = (label, { home, xdgCfg, geminiDir, appDataDir, csrf, httpPort, httpsPort }) => {
    const outStream = fs.createWriteStream(path.join(tmpRoot, `${label}.out.log`));
    const errStream = fs.createWriteStream(path.join(tmpRoot, `${label}.err.log`));
    const child = spawn(
      opts.lsBin,
      [
        '-standalone=true',
        '-use_mocked_data=true',
        '-disable_telemetry=true',
        '-enable_sidecars=true',
        '-dev_mode=true',
        `-gemini_dir=${geminiDir}`,
        `-app_data_dir=${appDataDir}`,
        '-config_dir=config',
        `-csrf_token=${csrf}`,
        `-http_server_port=${httpPort}`,
        `-https_server_port=${httpsPort}`,
        '-subclient_type=hub',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildSanitizedBaseEnv({
          HOME: home,
          XDG_CONFIG_HOME: xdgCfg,
          XDG_DATA_HOME: path.join(home, '.local', 'share'),
          ANTIGRAVITY_GEMINI_DIR: geminiDir,
          ANTIGRAVITY_APP_DATA_DIR: path.join(geminiDir, appDataDir),
          USAGE_MONITOR_APP_DATA_DIR: path.join(geminiDir, appDataDir),
          USAGE_MONITOR_DATA_DIR: path.join(tmpRoot, `${label}-sidecar-data`),
          // Prevent LS-spawned sidecars from fighting the harness's simulated win32 CDP bridge
          ANTIGRAVITY_DEVTOOLS_PORT_FILE: path.join(tmpRoot, 'disabled-devtools-port'),
          AG_USAGE_DISABLE_PRISM_CDP: '1',
        }),
      }
    );
    let errBuf = '';
    child.stderr.on('data', (chunk) => {
      if (sidecarPorts[label]) return;
      errBuf += chunk.toString('utf8');
      const m = errBuf.match(/Sidecar usage-monitor\/panel gateway listening on 127\.0\.0\.1:(\d+), proxying to loopback port (\d+)/);
      if (m) {
        sidecarPorts[label] = Number(m[2]);
      } else if (errBuf.length > 32768) {
        errBuf = errBuf.slice(-8192);
      }
    });
    child.stdout.pipe(outStream);
    child.stderr.pipe(errStream);
    procs.push(child);
    return child;
  };

  try {
    spawnLs('ls-win', {
      home: dirs.homeWin,
      xdgCfg: dirs.cfgWin,
      geminiDir: dirs.geminiWin,
      appDataDir: 'antigravity-dev-win',
      csrf: WIN_CSRF,
      httpPort: winHttp,
      httpsPort: winHttps,
    });
    spawnLs('ls-ssh', {
      home: dirs.homeSsh,
      xdgCfg: dirs.cfgSsh,
      geminiDir: dirs.geminiSsh,
      appDataDir: 'antigravity-dev-ssh',
      csrf: SSH_CSRF,
      httpPort: sshHttp,
      httpsPort: sshHttps,
    });

    await Promise.all([
      waitFor(async () => (await fetch(`http://127.0.0.1:${winHttp}/healthz`)).ok, {
        label: 'Local Windows LS /healthz',
      }),
      waitFor(async () => (await fetch(`http://127.0.0.1:${sshHttp}/healthz`)).ok, {
        label: 'Simulated SSH LS /healthz',
      }),
    ]);
    await waitFor(() => sidecarPorts['ls-win'] > 0 && sidecarPorts['ls-ssh'] > 0, {
      timeoutMs: 8000,
      intervalMs: 150,
      label: 'LS sidecar gateway ports',
    }).catch(() => {});

    await Promise.all(
      [
        [winHttp, WIN_CSRF],
        [sshHttp, SSH_CSRF],
      ].map(([port, token]) =>
        fetch(`http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/SetMendelFlagOverrides`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': token },
          body: JSON.stringify({ overrides: { 'enable-ui-sidecars': true } }),
        }).catch(() => null)
      )
    );

    let mockCascadeId = '';
    try {
      const seedId = crypto.randomUUID();
      const scRes = await fetch(
        `http://127.0.0.1:${winHttp}/exa.language_server_pb.LanguageServerService/StartCascade`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-codeium-csrf-token': WIN_CSRF,
          },
          body: JSON.stringify({ cascadeId: seedId }),
        }
      );
      if (scRes.ok) {
        const scJson = await scRes.json();
        mockCascadeId = String(scJson?.cascadeId || seedId);
      }
    } catch {
      mockCascadeId = '';
    }

    const chromeOut = fs.createWriteStream(path.join(tmpRoot, 'chrome.out.log'));
    const chromeErr = fs.createWriteStream(path.join(tmpRoot, 'chrome.err.log'));
    const chromeArgs = [
      ...(opts.headed ? ['--disable-gpu'] : ['--headless=new']),
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--ignore-certificate-errors',
      '--remote-debugging-port=0',
      `--user-data-dir=${dirs.chrome}`,
      '--window-size=1440,900',
      'about:blank',
    ];
    const chromeEnv = buildSanitizedBaseEnv();
    if (opts.headed) {
      chromeEnv.DISPLAY = origDisplay;
      if (origXauthority) chromeEnv.XAUTHORITY = origXauthority;
    }
    const chromeProc = spawn(opts.chromeBin, chromeArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: chromeEnv,
    });
    chromeProc.stdout.pipe(chromeOut);
    chromeProc.stderr.pipe(chromeErr);
    procs.push(chromeProc);

    const devToolsPortFile = path.join(dirs.chrome, 'DevToolsActivePort');
    const cdpPort = await waitFor(() => {
      if (!fs.existsSync(devToolsPortFile)) return 0;
      const line = fs.readFileSync(devToolsPortFile, 'utf8').trim().split(/\r?\n/)[0];
      const p = Number.parseInt(line || '', 10);
      return Number.isInteger(p) && p > 0 ? p : 0;
    }, { label: 'Chrome DevToolsActivePort' });

    const cdpVer = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
    const browserCdp = new CdpClient(cdpVer.webSocketDebuggerUrl);
    await browserCdp.connect();
    cdps.push(browserCdp);

    const initialTargets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const tab1Info = initialTargets.find((t) => t.type === 'page');
    if (!tab1Info) throw new Error('Chrome opened with no initial page target');

    const { targetId: tab2TargetId } = await browserCdp.send('Target.createTarget', {
      url: 'about:blank',
      background: true,
    });
    const targetsAfterCreate = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const tab2Info = targetsAfterCreate.find((t) => t.id === tab2TargetId);
    if (!tab2Info) throw new Error('Failed to create Tab 2 target');

    const tab1 = new CdpClient(tab1Info.webSocketDebuggerUrl);
    const tab2 = new CdpClient(tab2Info.webSocketDebuggerUrl);
    await Promise.all([tab1.connect(), tab2.connect()]);
    cdps.push(tab1, tab2);

    await Promise.all([
      tab1.send('Page.enable'),
      tab1.send('Runtime.enable'),
      tab1.send('Log.enable'),
      tab1.send('Performance.enable'),
      tab2.send('Page.enable'),
      tab2.send('Runtime.enable'),
      tab2.send('Log.enable'),
      tab2.send('Performance.enable'),
    ]);

    // Tab 1: Local Windows Antigravity 2.0 session
    await tab1.send('Page.addScriptToEvaluateOnNewDocument', {
      source: buildPageInitScript(WIN_CSRF, { sidecarPort: sidecarPorts['ls-win'] }),
    });

    // Tab 2: Simulated Windows -> Ubuntu SSH remote Antigravity window
    await tab2.send('Page.addScriptToEvaluateOnNewDocument', {
      source: buildPageInitScript(SSH_CSRF, { sshHost: 'ubuntu-dev-vm', sidecarPort: sidecarPorts['ls-ssh'] }),
    });

    await Promise.all([
      tab1.send('Page.navigate', { url: `https://127.0.0.1:${winHttps}/?useWebSocket=false` }),
      tab2.send('Page.navigate', { url: `https://127.0.0.1:${sshHttps}/?useWebSocket=false` }),
    ]);

    const waitHydrated = (cdp, label) =>
      waitFor(
        () =>
          cdp.evalVal(
            `Boolean(document.querySelector('.agy-home') && document.querySelector('[data-testid="agent-input-box"]'))`
          ),
        { timeoutMs: 15000, label }
      );
    logStep(opts, 'Waiting for Tab 1 & Tab 2 Antigravity hydration...');
    await Promise.all([
      waitHydrated(tab1, 'Tab 1 Antigravity hydration'),
      waitHydrated(tab2, 'Tab 2 Antigravity hydration'),
    ]);
    await new Promise((r) => setTimeout(r, 800));

    // Ensure the left sidebar is expanded on Tab 1 and Tab 2 if it starts collapsed
    const ensureLeftSidebarOpen = async (cdp) =>
      cdp
        .evalVal(`(() => {
          const leftNav = document.querySelector('[data-testid="sidebar-split"] > div:first-child, div[role="navigation"]');
          const leftRect = leftNav?.getBoundingClientRect?.() || null;
          if (leftRect && leftRect.width > 40) return { alreadyOpen: true, width: Math.round(leftRect.width) };
          const toggleBtn =
            document.querySelector('[data-testid="toggle-sidebar"]') ||
            document.querySelector('button[aria-label*="sidebar" i]:not([aria-label*="aux" i])') ||
            Array.from(document.querySelectorAll('header button, [data-testid="titlebar"] button, .titlebar button, button')).find((b) => {
              const r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && r.top < 72 && r.left < 320 && !b.closest('#ag-usage-monitor-capsule') &&
                (/sidebar|navigation|panel/i.test(b.getAttribute('aria-label') || b.getAttribute('title') || '') ||
                 Boolean(b.querySelector('svg')));
            });
          if (toggleBtn) {
            toggleBtn.click();
            return { toggled: true };
          }
          return { toggled: false };
        })()`)
        .catch(() => ({ toggled: false }));
    await Promise.all([ensureLeftSidebarOpen(tab1), ensureLeftSidebarOpen(tab2)]);
    await new Promise((r) => setTimeout(r, 400));

    logStep(opts, 'Capturing baseline performance (3x median)...');
    await browserCdp.send('Target.activateTarget', { targetId: tab1Info.id }).catch(() => {});
    // Baseline performance capture BEFORE injecting Usage Monitor + Obsidian Prism
    const baselinePerf = await runPerfSuite(tab1, opts, 3);
    logStep(opts, 'Baseline performance captured. Importing backend modules...');

    // CRITICAL: scrub inherited host env vars & set isolated env vars BEFORE importing backend/*.mjs
    for (const k of Object.keys(process.env)) {
      if (k.startsWith('ANTIGRAVITY_') || k.startsWith('USAGE_MONITOR_')) {
        delete process.env[k];
      }
    }
    process.env.HOME = dirs.homeWin;
    process.env.XDG_CONFIG_HOME = dirs.cfgWin;
    process.env.XDG_DATA_HOME = path.join(dirs.homeWin, '.local', 'share');
    process.env.USAGE_MONITOR_DATA_DIR = dirs.umData;
    process.env.ANTIGRAVITY_GEMINI_DIR = dirs.geminiWin;
    process.env.ANTIGRAVITY_APP_DATA_DIR = path.join(dirs.geminiWin, 'antigravity-dev-win');
    process.env.USAGE_MONITOR_APP_DATA_DIR = path.join(dirs.geminiWin, 'antigravity-dev-win');
    process.env.ANTIGRAVITY_DEVTOOLS_PORT_FILE = devToolsPortFile;
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${winHttp}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = WIN_CSRF;

    const [
      apiActionsMod,
      windowBridgeMod,
      prismCdpMod,
      endpointRegMod,
      lsRpcMod,
      standaloneMod,
    ] = await Promise.all([
      import('../backend/api-actions.mjs'),
      import('../backend/window-bridge.mjs'),
      import('../backend/prism-cdp-host.mjs'),
      import('../backend/endpoint-registry.mjs'),
      import('../backend/ls-rpc.mjs'),
      import('../backend/standalone-server.mjs'),
    ]);

    tab1.clearLogs();
    tab2.clearLogs();

    bridgeController = windowBridgeMod.createWindowBridgeController({
      handleApiRequest: (pathname, method, data, ctx) =>
        apiActionsMod.dispatchBridgeApiRequest(pathname, method, data, {
          ...(ctx?.endpointId !== undefined ? { endpointId: ctx.endpointId } : {}),
        }),
      readAssetFn: apiActionsMod.readLocalAsync,
      platform: 'win32',
      bindRemoteRpcInvoker: true,
      leaseFilePath: path.join(dirs.umData, 'window-bridge-lease.json'),
      env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: devToolsPortFile },
      getLocalHubPortsFn: () => ({
        allPorts: new Set([winHttp, winHttps]),
        httpsPorts: new Set([winHttps]),
        csrfTokens: new Set([WIN_CSRF]),
      }),
    });

    prismHost = prismCdpMod.createPrismCdpHost({
      onTargetEvent: () => {
        try {
          bridgeController?.syncAllWindows?.({ forceReinject: false });
        } catch {}
      },
    });

    logStep(opts, 'Starting simulated Windows bridge...');
    bridgeController.start();

    await waitFor(
      async () => {
        const b = bridgeController.getBridgeStatus();
        return b.aliveCount >= 2;
      },
      { timeoutMs: 15000, intervalMs: 250, label: 'Bridge attachment on both tabs' }
    );
    logStep(opts, 'Bridge attached. Settling 1.5s & capturing overlay-only performance (3x median)...');
    await new Promise((r) => setTimeout(r, 1500));
    await browserCdp.send('Target.activateTarget', { targetId: tab1Info.id }).catch(() => {});
    const overlayOnlyPerf = await runPerfSuite(tab1, opts, 3);

    logStep(opts, 'Starting Prism CDP host...');
    prismHost.start();

    await waitFor(
      async () => {
        const b = bridgeController.getBridgeStatus();
        const p = prismHost.getStatus();
        return b.aliveCount >= 2 && p.attachedPages >= 2;
      },
      { timeoutMs: 15000, intervalMs: 250, label: 'Bridge & Prism attachment on both tabs' }
    );
    logStep(opts, 'Bridge & Prism attached. Settling 2s...');
    await new Promise((r) => setTimeout(r, 2000));

    logStep(opts, 'Auditing remote SSH endpoints...');
    const remoteEndpoints = endpointRegMod.listRegisteredRemoteEndpoints();
    const remoteEpAudit = [];
    for (const ep of remoteEndpoints) {
      let tier1Status = null;
      let tier2Status = null;
      try {
        const r1 = await lsRpcMod.callLsRpc('GetUserStatus', {}, 3000, ep);
        tier1Status = { ok: true, hasUserStatus: Boolean(r1?.userStatus) };
      } catch (err) {
        tier1Status = { ok: false, error: err.message };
      }
      try {
        const r2 = await bridgeController.invokeRemoteWindowRpc(ep, 'GetUserStatus', {}, 3000);
        tier2Status = { ok: true, hasUserStatus: Boolean(r2?.userStatus) };
      } catch (err) {
        tier2Status = { ok: false, error: err.message };
      }
      remoteEpAudit.push({
        id: ep.id,
        label: ep.label,
        origin: ep.origin,
        hasStableHostKey: ep.hasStableHostKey,
        targetCount: ep.targets?.size || 0,
        tier1Status,
        tier2Status,
      });
    }

    logStep(opts, 'Inspecting Tab 1 (Local Windows) & Tab 2 (Simulated SSH)...');
    await browserCdp.send('Target.activateTarget', { targetId: tab1Info.id }).catch(() => {});
    // Inspect Tab 1 (Local Windows) and Tab 2 (Simulated SSH)
    const tab1Audit = await inspectWorkbenchTab(tab1, {
      clickSettings: true,
      screenshotDir: opts.screenshotsDir,
      screenshotPrefix: 'win-local',
    });
    await browserCdp.send('Target.activateTarget', { targetId: tab2TargetId }).catch(() => {});
    const tab2Audit = await inspectWorkbenchTab(tab2, {
      clickSettings: false,
      screenshotDir: opts.screenshotsDir,
      screenshotPrefix: 'ssh-remote',
    });
    await browserCdp.send('Target.activateTarget', { targetId: tab1Info.id }).catch(() => {});

    logStep(opts, 'Auditing Standalone Web UI in Tab 3...');
    standaloneServer = standaloneMod.createStandaloneWebServer({
      host: '127.0.0.1',
      port: 0,
      lsAddr: `127.0.0.1:${winHttp}`,
      csrfToken: WIN_CSRF,
      skipStartupDiscovery: true,
    });
    const standaloneStatus = await standaloneServer.start();
    const { targetId: tab3TargetId } = await browserCdp.send('Target.createTarget', {
      url: 'about:blank',
    });
    const targetsWithStandalone = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const tab3Info = targetsWithStandalone.find((t) => t.id === tab3TargetId);
    const tab3 = new CdpClient(tab3Info.webSocketDebuggerUrl);
    await tab3.connect();
    cdps.push(tab3);
    await Promise.all([tab3.send('Page.enable'), tab3.send('Runtime.enable'), tab3.send('Log.enable')]);
    await tab3.send('Page.navigate', { url: standaloneStatus.url });
    await waitFor(
      () => tab3.evalVal(`Boolean(document.querySelector('.nav-tabs, nav, .app-shell'))`),
      { timeoutMs: 10000, label: 'Standalone Web UI render' }
    );
    await new Promise((r) => setTimeout(r, 1000));
    const standaloneTabClicks = await tab3.evalVal(`(async () => {
      const tabs = Array.from(document.querySelectorAll('.pill-tab, .nav-tab, [data-tab]'));
      const visited = [];
      for (const btn of tabs) {
        btn.click();
        await new Promise(r => setTimeout(r, 150));
        visited.push(String(btn.textContent || '').trim());
      }
      return {
        title: document.title,
        tabCount: tabs.length,
        visited,
        bodyLen: (document.body?.innerText || '').trim().length,
      };
    })()`);
    if (opts.screenshotsDir) {
      const shot = await tab3.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(
        path.join(opts.screenshotsDir, 'standalone-panel.png'),
        Buffer.from(shot.data, 'base64')
      );
    }
    const standaloneAudit = {
      url: standaloneStatus.url,
      ...standaloneTabClicks,
      consoleErrors: [...tab3.consoleErrors],
      exceptions: [...tab3.exceptions],
    };
    if (!opts.keepAlive) {
      await browserCdp.send('Target.closeTarget', { targetId: tab3TargetId }).catch(() => {});
    }

    // Sample capsule text over 6s (crossing two 3s bridge poll intervals) to verify zero flickering
    logStep(opts, 'Checking capsule stability (6s)...');
    const capsuleSamples = [];
    for (let s = 0; s < 6; s += 1) {
      const sample = await tab1.evalVal(`(() => {
        const host = document.querySelector('#ag-usage-monitor-capsule, .wm-capsule-host');
        const btn = host?.shadowRoot?.querySelector?.('button.wm-capsule-btn, .wm-capsule-btn');
        return String(btn?.textContent || '').replace(/\\s+/g, ' ').trim();
      })()`).catch(() => '');
      capsuleSamples.push(sample);
      if (s < 5) await new Promise((r) => setTimeout(r, 1000));
    }
    const uniqueCapsuleSamples = Array.from(new Set(capsuleSamples));
    const capsuleStability = {
      samples: capsuleSamples,
      uniqueCount: uniqueCapsuleSamples.length,
      flickered: uniqueCapsuleSamples.length > 1,
    };

    // Open seeded conversation tab (/c/<uuid>) and trigger right auxiliary sidebar during audit
    let convSidebarAudit = null;
    let convUrl = '';
    let convTargetId = '';
    if (mockCascadeId) {
      logStep(opts, 'Opening Conversation + Right Auxiliary Sidebar tab...');
      try {
        const created = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
        convTargetId = created.targetId;
        const targetsWithConv = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
        const convInfo = targetsWithConv.find((t) => t.id === convTargetId);
        if (convInfo) {
          const convCdp = new CdpClient(convInfo.webSocketDebuggerUrl);
          await convCdp.connect();
          cdps.push(convCdp);
          await Promise.all([convCdp.send('Page.enable'), convCdp.send('Runtime.enable'), convCdp.send('Log.enable')]);
          await convCdp.send('Page.addScriptToEvaluateOnNewDocument', {
            source: buildPageInitScript(WIN_CSRF, { sidecarPort: sidecarPorts['ls-win'] }),
          });
          convUrl = `https://127.0.0.1:${winHttps}/c/${mockCascadeId}?useWebSocket=false`;
          await convCdp.send('Page.navigate', { url: convUrl });
          await waitFor(
            () =>
              convCdp.evalVal(
                `Boolean(document.querySelector('[data-testid="conversation-view"], [data-testid="agent-input-box"]'))`
              ),
            { timeoutMs: 12000, label: 'Conversation view hydration' }
          );
          await bridgeController.syncAllWindows().catch(() => {});
          await prismHost.scanAndAttachTargets().catch(() => {});
          await new Promise((r) => setTimeout(r, 1200));

          const readAuxState = async () =>
            convCdp.evalVal(`(() => {
              const auxSash = document.querySelector('[data-testid="aux-pane-sash"]');
              const auxSplit = document.querySelector('[data-testid="aux-pane-split"]');
              const auxPane = auxSash?.nextElementSibling || auxSplit?.lastElementChild || null;
              const auxRect = auxPane?.getBoundingClientRect?.() || null;
              const iframe = document.querySelector('[data-testid="aux-pane-split"] iframe, iframe');
              const iframeRect = iframe?.getBoundingClientRect?.() || null;
              const toggleBtn = document.querySelector('[data-testid="toggle-aux-sidebar"]');
              return {
                sash: Boolean(auxSash),
                paneWidth: Math.round(auxRect?.width || 0),
                hasIframe: Boolean(iframe),
                iframeWidth: Math.round(iframeRect?.width || 0),
                iframeHeight: Math.round(iframeRect?.height || 0),
                splitChildren: auxSplit?.children?.length || 0,
                toggleAria:
                  toggleBtn?.getAttribute('aria-expanded') ||
                  toggleBtn?.getAttribute('data-state') ||
                  '',
              };
            })()`).catch(() => ({ sash: false, paneWidth: 0, hasIframe: false, iframeWidth: 0, iframeHeight: 0, splitChildren: 0, toggleAria: '' }));

          const stageTrace = {
            beforeCapsule: await readAuxState(),
          };

          // 1) Click the Usage Monitor stats capsule (wm-capsule-btn) to trigger More actions -> Plugins -> Usage Monitor
          const capsuleClick = await convCdp.evalVal(`(() => {
            const host = document.querySelector('#ag-usage-monitor-capsule, .wm-capsule-host');
            const btn = host?.shadowRoot?.querySelector?.('button.wm-capsule-btn, .wm-capsule-btn');
            if (!btn) return { clicked: false };
            btn.click();
            return { clicked: true, text: (btn.textContent || '').replace(/\\s+/g, ' ').trim() };
          })()`).catch(() => ({ clicked: false }));

          await new Promise((r) => setTimeout(r, 1800));
          stageTrace.afterCapsule = await readAuxState();
          const auxOpenAfterCapsule = Boolean(
            stageTrace.afterCapsule.sash || stageTrace.afterCapsule.paneWidth > 40
          );
          let fallbackToggleClicked = false;
          if (!auxOpenAfterCapsule) {
            fallbackToggleClicked = await convCdp.evalVal(`(() => {
              const tgl = document.querySelector('[data-testid="toggle-aux-sidebar"]');
              if (tgl) { tgl.click(); return true; }
              return false;
            })()`).catch(() => false);
            if (fallbackToggleClicked) {
              await new Promise((r) => setTimeout(r, 900));
            }
          }
          stageTrace.afterToggle = await readAuxState();

          let hasIframeNow = Boolean(stageTrace.afterToggle.hasIframe);
          let auxMoreClicked = { skipped: hasIframeNow };
          let pluginsOpened = { skipped: hasIframeNow };
          let usageMonitorClicked = { skipped: hasIframeNow };

          if (!hasIframeNow) {
            // 2) First check if Usage Monitor is already listed directly in the auxiliary pane (excluding Close Usage Monitor)
            const directAuxItem = await convCdp.evalVal(`(() => {
              const auxSplit = document.querySelector('[data-testid="aux-pane-split"]');
              if (!auxSplit) return { clicked: false };
              const candidates = Array.from(auxSplit.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"]'));
              const matches = candidates.filter((el) => {
                if (el.closest('#ag-usage-monitor-capsule')) return false;
                const aria = (el.getAttribute('aria-label') || '').trim();
                const txt = (el.innerText || el.textContent || '').trim();
                const combined = aria + ' ' + txt;
                if (!/Usage Monitor/i.test(combined)) return false;
                if (/\\bclose\\b/i.test(aria) || /\\bclose\\b/i.test(txt)) return false;
                return true;
              });
              const match = matches.find((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              }) || matches[0];
              if (!match) return { clicked: false };
              const rect = match.getBoundingClientRect();
              const info = {
                tagName: match.tagName,
                ariaLabel: match.getAttribute('aria-label') || '',
                text: (match.innerText || match.textContent || '').trim(),
                rectWidth: Math.round(rect.width),
              };
              match.click();
              return { clicked: true, ...info };
            })()`).catch(() => ({ clicked: false }));

            if (directAuxItem?.clicked) {
              usageMonitorClicked = { via: 'aux-direct', ...directAuxItem };
              auxMoreClicked = { skipped: true };
              pluginsOpened = { skipped: true };
              await new Promise((r) => setTimeout(r, 1500));
              stageTrace.afterDirectAux = await readAuxState();
            } else {
              // 3) Otherwise open topbar More actions menu (excluding Customize Sections) -> Plugins -> Usage Monitor
              auxMoreClicked = await convCdp.evalVal(`(() => {
                const headerMore = document.querySelector('button[aria-label="More actions"]');
                const sash = document.querySelector('[data-testid="aux-pane-sash"]');
                const auxRoot = sash?.nextElementSibling || document.querySelector('[data-testid="aux-pane-split"] > div:last-child');
                const auxBtns = auxRoot
                  ? Array.from(auxRoot.querySelectorAll('button')).filter((b) => {
                      const r = b.getBoundingClientRect();
                      const aria = b.getAttribute('aria-label') || '';
                      return (
                        r.width > 0 &&
                        r.height > 0 &&
                        aria !== 'Customize Sections' &&
                        !b.closest('[data-testid="new-tab-search-input"]')
                      );
                    })
                  : [];
                const menuBtn =
                  headerMore ||
                  auxBtns.find((b) => b.getAttribute('aria-haspopup') === 'menu') ||
                  auxBtns.find((b) => /more/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || ''))) ||
                  auxBtns[auxBtns.length - 1];
                if (!menuBtn) return { clicked: false, reason: 'no-menu-btn' };
                menuBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
                menuBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
                menuBtn.click();
                return { clicked: true, aria: menuBtn.getAttribute('aria-label') || '', text: (menuBtn.innerText || '').trim() };
              })()`).catch(() => ({ clicked: false }));

              await new Promise((r) => setTimeout(r, 450));
              pluginsOpened = await convCdp.evalVal(`(() => {
                const trig = document.querySelector('[data-testid="plugins-submenu-trigger"]');
                if (!trig) return { found: false };
                trig.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
                trig.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
                trig.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
                trig.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
                trig.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
                trig.click();
                return { found: true, text: (trig.innerText || '').trim() };
              })()`).catch(() => ({ found: false }));

              await new Promise((r) => setTimeout(r, 500));
              usageMonitorClicked = await convCdp.evalVal(`(() => {
                const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="option"], button'));
                const match = items.find((el) => /Usage Monitor/i.test((el.innerText || el.textContent || '').trim()) && !el.closest('#ag-usage-monitor-capsule'));
                if (!match) return { clicked: false };
                match.click();
                return { clicked: true, text: (match.innerText || '').trim() };
              })()`).catch(() => ({ clicked: false }));

              if (usageMonitorClicked?.clicked) {
                await new Promise((r) => setTimeout(r, 1500));
              } else {
                await convCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
                await convCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
                await new Promise((r) => setTimeout(r, 250));
              }
            }
          }

          // 5) Post-mount visibility ensure: if iframe mounted in a collapsed aux pane, toggle aux sidebar open
          let reopenedAfterCollapse = false;
          const postMountState = await readAuxState();
          stageTrace.beforePostMountCheck = postMountState;
          if (postMountState.hasIframe && (postMountState.paneWidth < 40 || postMountState.iframeWidth < 40)) {
            const toggled = await convCdp.evalVal(`(() => {
              const tgl = document.querySelector('[data-testid="toggle-aux-sidebar"]');
              if (tgl) { tgl.click(); return true; }
              return false;
            })()`).catch(() => false);
            if (toggled) {
              reopenedAfterCollapse = true;
              await new Promise((r) => setTimeout(r, 900));
            }
          }
          stageTrace.afterPostMountCheck = await readAuxState();

          convSidebarAudit = await convCdp.evalVal(`(() => {
            const leftNav = document.querySelector('[data-testid="sidebar-split"] > div:first-child, div[role="navigation"]');
            const leftRect = leftNav?.getBoundingClientRect?.() || null;
            const auxSash = document.querySelector('[data-testid="aux-pane-sash"]');
            const auxSplit = document.querySelector('[data-testid="aux-pane-split"]');
            const auxPane = auxSash?.nextElementSibling || auxSplit?.lastElementChild || null;
            const auxRect = auxPane?.getBoundingClientRect?.() || null;
            const iframe = document.querySelector('[data-testid="aux-pane-split"] iframe, iframe');
            const rawIframeRect = iframe?.getBoundingClientRect?.() || null;
            const iframeRect = rawIframeRect
              ? { width: Math.round(rawIframeRect.width), height: Math.round(rawIframeRect.height) }
              : null;
            const tabLabels = Array.from(document.querySelectorAll('[data-testid="aux-pane-split"] [role="tab"], [data-testid="aux-pane-split"] button')).map(b => (b.innerText || b.getAttribute('aria-label') || '').trim()).filter(Boolean).slice(0, 20);
            return {
              leftSidebarVisible: Boolean(leftRect && leftRect.width > 40),
              leftSidebarWidth: Math.round(leftRect?.width || 0),
              auxPaneOpen: Boolean(auxSash || (auxRect && auxRect.width > 40 && auxSplit?.children?.length > 1)),
              auxPaneWidth: Math.round(auxRect?.width || 0),
              hasIframe: Boolean(iframe),
              iframeRect,
              iframeVisible: Boolean(iframeRect && iframeRect.width > 100 && iframeRect.height > 100),
              iframeSrc: iframe?.getAttribute?.('src') || '',
              auxButtons: tabLabels,
            };
          })()`);
          convSidebarAudit = {
            url: convUrl,
            stageTrace,
            reopenedAfterCollapse,
            capsuleClick,
            fallbackToggleClicked,
            auxMoreClicked,
            pluginsOpened,
            usageMonitorClicked,
            ...convSidebarAudit,
            consoleErrors: [...convCdp.consoleErrors],
            exceptions: [...convCdp.exceptions],
          };

          if (opts.screenshotsDir) {
            const shot = await convCdp.send('Page.captureScreenshot', { format: 'png' });
            fs.writeFileSync(
              path.join(opts.screenshotsDir, 'win-conv-sidebars.png'),
              Buffer.from(shot.data, 'base64')
            );
          }

          await browserCdp.send('Target.activateTarget', { targetId: convTargetId }).catch(() => {});

          let modelPickerAudit = null;
          try {
            const triggerClicked = await convCdp.evalVal(`(() => {
              const btn =
                document.querySelector('[data-testid="model-selector-trigger"]') ||
                document.querySelector('button[aria-label^="Select model"]') ||
                Array.from(document.querySelectorAll('button')).find((b) =>
                  /gemini-3\\.1-pro/i.test(b.textContent || '')
                );
              if (!btn) return false;
              btn.click();
              return true;
            })()`);
            if (triggerClicked) {
              await new Promise((r) => setTimeout(r, 800));
            }
            const pickerState = await convCdp.evalVal(`(() => {
              const panel = document.querySelector('[data-testid="model-selector-panel"], [role="menu"]');
              let sc = null;
              let op = null;
              const startEl = panel || document.querySelector('[data-testid="model-selector-trigger"]');
              if (startEl) {
                const fiberKey = Object.keys(startEl).find(
                  (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
                );
                let cur = fiberKey ? startEl[fiberKey] : null;
                if (cur && cur.alternate) {
                  let root = cur;
                  for (let g = 0; root.return && g < 80; g += 1) root = root.return;
                  if (root && root.stateNode && root.stateNode.current && root.stateNode.current !== root) {
                    cur = cur.alternate;
                  }
                }
                for (let step = 0; cur && step < 500; step += 1, cur = cur.return) {
                  const props = cur.memoizedProps;
                  if (!props || typeof props !== 'object') continue;
                  const val = props.value;
                  if (!sc && val && typeof val === 'object' && val.effortIndex instanceof Map && Array.isArray(val.modelOptions)) {
                    sc = val;
                  }
                  if (typeof props.setIsOpen === 'function' && typeof props.setSelectedModel === 'function' && Array.isArray(props.modelOptions)) {
                    op = props;
                  }
                  if (sc && op) break;
                }
              }
              const ctrlState = window.__agPrismEffortSlider?.getState?.() || null;
              const orchBar =
                panel?.querySelector?.('[data-testid="orchestrator-effort-bar"]') ||
                document.querySelector('[data-testid="orchestrator-effort-bar"]');
              const sliderEl = document.querySelector(
                '.ces-ag-section, .ces-root, [data-ces-effort-row="true"]:not([data-testid="orchestrator-effort-bar"])'
              );
              const r = sliderEl?.getBoundingClientRect?.() || null;
              return {
                panelOpen: Boolean(panel),
                fiberContextFound: Boolean(sc),
                hasUnwrappedSetter: Boolean(op),
                modelOptionsCount: Array.isArray(sc?.modelOptions) ? sc.modelOptions.length : 0,
                modelOptionLabels: Array.isArray(sc?.modelOptions)
                  ? sc.modelOptions.slice(0, 10).map((m) => String(m?.label || ''))
                  : [],
                effortIndexSize: sc?.effortIndex instanceof Map ? sc.effortIndex.size : 0,
                orchestratorPlannersCount: Array.isArray(sc?.orchestratorPlanners)
                  ? sc.orchestratorPlanners.length
                  : 0,
                controllerMountedPrism: Boolean(ctrlState?.mountedPrism),
                controllerMode: ctrlState?.mode || null,
                controllerExecutedScans: Number(ctrlState?.perfStats?.executedScans || 0),
                orchBarMounted: Boolean(orchBar),
                orchBarHidden: orchBar?.getAttribute?.('data-row-hidden') === 'true',
                sliderMounted: Boolean(sliderEl),
                sliderVisible: Boolean(r && r.width > 0 && r.height > 0),
                mockedSingleEffortOnly: Boolean(
                  sc &&
                    (sc.effortIndex instanceof Map ? sc.effortIndex.size === 0 : true) &&
                    (!Array.isArray(sc.orchestratorPlanners) || sc.orchestratorPlanners.length === 0)
                ),
              };
            })()`);
            modelPickerAudit = {
              triggerFound: Boolean(triggerClicked),
              ...pickerState,
            };
            if (opts.screenshotsDir) {
              const shotPicker = await convCdp.send('Page.captureScreenshot', { format: 'png' });
              fs.writeFileSync(
                path.join(opts.screenshotsDir, 'win-conv-model-picker.png'),
                Buffer.from(shotPicker.data, 'base64')
              );
            }
            await convCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
            await convCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
            await new Promise((r) => setTimeout(r, 300));
          } catch (err) {
            modelPickerAudit = { error: err.message };
          }

          let omniAudit = null;
          try {
            await convCdp.evalVal(`(() => {
              document.querySelectorAll('[data-ag-harness="1"]').forEach((el) => el.remove());
              const host =
                document.querySelector('[data-testid="conversation-view"]') ||
                document.querySelector('main') ||
                document.body;
              const wrap = document.createElement('div');
              wrap.setAttribute('data-testid', 'agent-response');
              wrap.setAttribute('data-ag-harness', '1');
              const body = document.createElement('div');
              body.className = 'markdown-body';
              body.textContent = 'See https://example.com/docs and src/main.js';
              wrap.appendChild(body);
              host.appendChild(wrap);
              wrap.scrollIntoView({ block: 'center', behavior: 'instant' });
              return true;
            })()`);
            await new Promise((r) => setTimeout(r, 1200));
            const preMenu = await convCdp.evalVal(`(() => {
              const styleMounted = Boolean(document.getElementById('ag-prism-omni-css'));
              const highlightActive = Boolean(
                (typeof CSS !== 'undefined' && CSS.highlights?.has?.('ag-omni-url')) ||
                  document.querySelector('.ag-omni-autolink')
              );
              const md = document.querySelector('[data-ag-harness="1"] .markdown-body');
              let x = 0;
              let y = 0;
              if (md) {
                const walker = document.createTreeWalker(md, NodeFilter.SHOW_TEXT);
                let textNode = null;
                let n;
                while ((n = walker.nextNode())) {
                  if ((n.nodeValue || '').includes('https://example.com/docs')) {
                    textNode = n;
                    break;
                  }
                }
                if (textNode) {
                  const idx = textNode.nodeValue.indexOf('https://example.com/docs');
                  const range = document.createRange();
                  range.setStart(textNode, idx);
                  range.setEnd(textNode, idx + 'https://example.com/docs'.length);
                  const rect = range.getBoundingClientRect();
                  if (rect && rect.width > 0 && rect.height > 0) {
                    x = Math.round(rect.left + rect.width / 2);
                    y = Math.round(rect.top + rect.height / 2);
                  }
                }
                if (!x && !y) {
                  const mr = md.getBoundingClientRect();
                  x = Math.round(mr.left + Math.min(80, mr.width / 2));
                  y = Math.round(mr.top + mr.height / 2);
                }
              }
              return { styleMounted, highlightActive, x, y };
            })()`);
            await convCdp.send('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x: preMenu.x,
              y: preMenu.y,
              button: 'right',
              buttons: 2,
              clickCount: 1,
            });
            await convCdp.send('Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x: preMenu.x,
              y: preMenu.y,
              button: 'right',
              buttons: 0,
              clickCount: 1,
            });
            await new Promise((r) => setTimeout(r, 400));
            const menuState = await convCdp.evalVal(`(() => {
              const menu = document.querySelector('.ag-omni-menu');
              return {
                menuOpened: Boolean(menu),
                menuTextSample: String(menu?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 160),
              };
            })()`);
            omniAudit = {
              styleMounted: Boolean(preMenu?.styleMounted),
              highlightActive: Boolean(preMenu?.highlightActive),
              targetPoint: { x: preMenu?.x || 0, y: preMenu?.y || 0 },
              ...menuState,
            };
            if (opts.screenshotsDir) {
              const shotOmni = await convCdp.send('Page.captureScreenshot', { format: 'png' });
              fs.writeFileSync(
                path.join(opts.screenshotsDir, 'win-conv-omni.png'),
                Buffer.from(shotOmni.data, 'base64')
              );
            }
            await convCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
            await convCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
            await new Promise((r) => setTimeout(r, 250));
            await convCdp.evalVal(`(() => {
              document.querySelectorAll('[data-ag-harness="1"]').forEach((el) => el.remove());
              return true;
            })()`).catch(() => {});
          } catch (err) {
            omniAudit = { error: err.message };
          }

          convSidebarAudit.modelPickerAudit = modelPickerAudit;
          convSidebarAudit.omniAudit = omniAudit;

          try {
            convSidebarAudit.perfWorkload = await runPerfWorkload(convCdp, 'workingWithTyping', opts);
            convSidebarAudit.perfProbe = await convCdp
              .evalVal('window.__agPerfProbe?.snapshot?.() || null')
              .catch(() => null);
          } catch (err) {
            convSidebarAudit.perfWorkload = { error: err.message };
          }

          if (!opts.keepAlive) {
            await browserCdp.send('Target.closeTarget', { targetId: convTargetId }).catch(() => {});
          }
        }
      } catch (err) {
        convSidebarAudit = { error: err.message };
      }
    }

    logStep(opts, 'Capturing post-injection performance (3x median)...');
    await browserCdp.send('Target.activateTarget', { targetId: tab1Info.id }).catch(() => {});
    // Post-injection performance capture on Tab 1
    const injectedPerf = await runPerfSuite(tab1, opts, 3);

    let profileSummary = null;
    if (opts.profileDir) {
      logStep(opts, 'Capturing CPU profiles for pointerSweep, streamDom & workingWithTyping...');
      const scriptSourceCache = new Map();
      profileSummary = {
        pointerSweep: await captureWorkloadCpuProfile(tab1, 'pointerSweep', opts, scriptSourceCache),
        streamDom: await captureWorkloadCpuProfile(tab1, 'streamDom', opts, scriptSourceCache),
        workingWithTyping: await captureWorkloadCpuProfile(tab1, 'workingWithTyping', opts, scriptSourceCache),
      };
    }

    let traceSummary = null;
    if (opts.trace) {
      try {
        traceSummary = await captureWorkloadTrace(tab1, 'workingWithTyping', opts);
      } catch (err) {
        logStep(opts, `Chrome trace capture failed: ${err.message}`);
      }
    }
    const tab1PerfProbe = await tab1
      .evalVal('window.__agPerfProbe?.snapshot?.() || null')
      .catch(() => null);
    const tab1OverlayPerf = await tab1
      .evalVal('window.__AGUsageMonitorOverlay?.getPerfStats?.() || null')
      .catch(() => null);

    const perfReport = normalizePerfTelemetryReport({
      ...(tab1PerfProbe && typeof tab1PerfProbe === 'object' ? tab1PerfProbe : {}),
      source: 'dev-harness',
      captureMode: opts.trace ? 'harness+trace' : 'harness',
      hostLabel: 'ubuntu-harness',
      platform: process.platform,
      workloads: injectedPerf,
      traceSummary,
      cdpMetrics: injectedPerf?.workingWithTyping || null,
      overlayPerf: tab1OverlayPerf,
    });
    if (tab1OverlayPerf && perfReport.subsystems && !perfReport.subsystems['overlay.renderCapsule'] && tab1OverlayPerf.pollCount > 0) {
      perfReport.subsystems['overlay.renderCapsule'] = {
        count: tab1OverlayPerf.pollCount,
        totalMs: tab1OverlayPerf.totalRenderMs,
        avgMs: Number((tab1OverlayPerf.totalRenderMs / tab1OverlayPerf.pollCount).toFixed(3)),
        maxMs: tab1OverlayPerf.maxRenderMs,
        lastMs: tab1OverlayPerf.lastRenderMs,
        workingCount: 0,
        workingTotalMs: 0,
        workingAvgMs: 0,
        workingMaxMs: 0,
      };
    }
    if (opts.perfOut) {
      fs.mkdirSync(path.dirname(opts.perfOut), { recursive: true });
      fs.writeFileSync(opts.perfOut, JSON.stringify(perfReport, null, 2));
    }
    logStep(opts, 'Audit complete.');

    const isolationOk =
      tab1Audit?.homeRpcCheck?.sessions === 0 &&
      tab1Audit?.homeRpcCheck?.tokens === 0 &&
      tab2Audit?.homeRpcCheck?.sessions === 0 &&
      tab2Audit?.homeRpcCheck?.tokens === 0;

    const report = {
      ok: true,
      isolationOk,
      capsuleStability,
      environment: {
        lsBin: opts.lsBin,
        chromeBin: opts.chromeBin,
        nodeVersion: process.version,
        cdpPort,
        winLs: { http: winHttp, https: winHttps, sidecarPort: sidecarPorts['ls-win'] || 0 },
        sshLs: { http: sshHttp, https: sshHttps, sidecarPort: sidecarPorts['ls-ssh'] || 0 },
      },
      bridgeStatus: bridgeController.getBridgeStatus(),
      prismHostStatus: prismHost.getStatus(),
      remoteEndpoints: remoteEpAudit,
      tab1LocalWindows: tab1Audit,
      tab2SimulatedSsh: tab2Audit,
      convSidebarAudit,
      standalonePanel: standaloneAudit,
      performance: {
        baseline: baselinePerf,
        overlayOnly: overlayOnlyPerf,
        injected: injectedPerf,
        ...(profileSummary ? { profiles: profileSummary } : {}),
        ...(traceSummary ? { traceSummary } : {}),
      },
      perfReport,
    };

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('=== DEV ANTIGRAVITY HARNESS REPORT ===');
      console.log(JSON.stringify(report, null, 2));
    }

    if (opts.keepAlive) {
      if (convTargetId) {
        await browserCdp.send('Target.activateTarget', { targetId: convTargetId }).catch(() => {});
      }
      const standalonePort = new URL(standaloneStatus.url).port;
      console.log(`\n[harness] --keep-alive active:`);
      console.log(`  Local Windows Antigravity: https://127.0.0.1:${winHttps}/ (CSRF: ${WIN_CSRF})`);
      if (convUrl) {
        console.log(`  Conversation + Sidebars:   ${convUrl} (auxPaneOpen=${Boolean(convSidebarAudit?.auxPaneOpen)})`);
      }
      console.log(`  Simulated SSH Antigravity: https://127.0.0.1:${sshHttps}/ (CSRF: ${SSH_CSRF})`);
      console.log(`  Standalone Usage Monitor:  ${standaloneStatus.url}`);
      console.log(`  Chrome DevTools (CDP):     http://127.0.0.1:${cdpPort}`);
      console.log(`  SSH forward from Windows:  ssh -L ${standalonePort}:127.0.0.1:${standalonePort} -L ${cdpPort}:127.0.0.1:${cdpPort} ${origUsername}@<vm-ip>`);
      console.log('[harness] Running interactively until SIGINT/SIGTERM.');
      await new Promise((resolve) => {
        process.once('SIGINT', resolve);
        process.once('SIGTERM', resolve);
      });
    }
  } finally {
    await Promise.allSettled([
      prismHost?.stop?.(),
      bridgeController?.stop?.({ disposeWindows: false }),
      standaloneServer?.stop?.(),
    ]);
    for (const c of cdps) c.close();
    await Promise.allSettled(procs.map((p) => killProcessTree(p)));
    if (!opts.keepTmp) {
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch {}
    } else {
      console.error(`[harness] Preserved tmp dir: ${tmpRoot}`);
    }
  }
}

main().catch((err) => {
  console.error('[harness] Fatal:', err);
  process.exit(1);
});
