import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  getBackendPerfSnapshot,
  ingestPerfTelemetrySnapshot,
  readPerfTelemetryStore,
  recordBackendPerfSpan,
  resetPerfTelemetryStoreForTest,
} from '../backend/perf-telemetry-store.mjs';
import { buildPrismChannel1Expression } from '../prism/prism-bundler.mjs';
import {
  comparePerfTelemetryReports,
  computeFramePacingSummary,
  formatPerfComparisonTable,
  normalizePerfTelemetryReport,
  summarizeChromeTraceEvents,
} from '../shared/perf-telemetry-schema.mjs';
import { PERF_TELEMETRY_MSG_TYPES } from '../shared/window-bridge-protocol.mjs';
import { backendHarness } from './backend-harness.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PANEL_DIR = path.resolve(__dirname, '..');
const PERF_PROBE_PATH = path.resolve(PANEL_DIR, 'prism/perf-probe.js');
const CLI_PATH = path.resolve(PANEL_DIR, 'scripts/perf-telemetry.mjs');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(tmpdir(), prefix));
}

test('computeFramePacingSummary computes percentiles, fps, and jank counts', () => {
  const empty = computeFramePacingSummary([]);
  assert.equal(empty.frames, 0);
  assert.equal(empty.fps, 0);

  const s = computeFramePacingSummary([16, 16, 16, 40, 120, -5, NaN, 70000]);
  assert.equal(s.frames, 5);
  assert.equal(s.maxFrameMs, 120);
  assert.equal(s.jank33Count, 2);
  assert.equal(s.jank100Count, 1);
  assert.ok(s.fps > 0);
});

test('normalizePerfTelemetryReport clamps numbers and redacts urls / tokens', () => {
  const r = normalizePerfTelemetryReport({
    source: 'https://example.com/secret?token=abc',
    hostLabel: 'Bearer abc123def',
    routeKind: 'weird',
    durationMs: -5,
    framePacing: { all: { fps: 99999, p95FrameMs: 'nope', frames: 10.6 } },
    longTasks: { all: { count: 3, totalMs: 120, maxMs: 70 } },
    subsystems: { 'smoothCaret.measure': { count: 4, totalMs: 2, maxMs: 1 } },
    sidebarPerf: { fetchCount: 3 },
  });
  assert.equal(r.schemaVersion, 1);
  assert.equal(r.routeKind, 'other');
  assert.equal(r.durationMs, 0);
  assert.ok(!r.source.includes('example.com'));
  assert.ok(!r.hostLabel.includes('abc123def'));
  assert.equal(r.framePacing.all.fps, 1000);
  assert.equal(r.framePacing.all.p95FrameMs, 0);
  assert.equal(r.longTasks.all.count, 3);
  assert.equal(r.subsystems['smoothCaret.measure'].avgMs, 0.5);
  assert.equal(r.sidebarPerf.fetchCount, 3);
  assert.equal(normalizePerfTelemetryReport(null).routeKind, 'other');
});

test('summarizeChromeTraceEvents buckets main-thread and compositor events', () => {
  const events = [
    { ph: 'M', name: 'thread_name', pid: 1, tid: 1, args: { name: 'CrRendererMain' } },
    { ph: 'X', name: 'Layout', pid: 1, tid: 1, ts: 1000, dur: 4000 },
    { ph: 'X', name: 'Paint', pid: 1, tid: 1, ts: 6000, dur: 2000 },
    { ph: 'X', name: 'FireAnimationFrame', pid: 1, tid: 1, ts: 9000, dur: 3000 },
    { ph: 'X', name: 'RasterTask', pid: 1, tid: 2, ts: 12000, dur: 5000 },
  ];
  const s = summarizeChromeTraceEvents(events);
  assert.equal(s.eventCount, events.length);
  assert.equal(s.mainThreadMs.Layout, 4);
  assert.equal(s.mainThreadMs.Paint, 2);
  assert.equal(s.mainThreadMs.FireAnimationFrame, 3);
  assert.equal(s.compositorAndGpuMs.RasterTask, 5);
  assert.equal(summarizeChromeTraceEvents(null).eventCount, 0);
});

test('comparePerfTelemetryReports flags regressions and formats a table', () => {
  const base = {
    hostLabel: 'ubuntu-harness',
    platform: 'linux',
    framePacing: { all: { fps: 60, p95FrameMs: 17, maxFrameMs: 30, jank33Count: 0 } },
    longTasks: { all: { count: 1, maxMs: 55 } },
  };
  const target = {
    hostLabel: 'windows-ssh',
    platform: 'win32',
    framePacing: { all: { fps: 20, p95FrameMs: 60, maxFrameMs: 200, jank33Count: 12 } },
    longTasks: { all: { count: 9, maxMs: 300 } },
    subsystems: { 'uiRuntime.sync': { count: 10, totalMs: 80, maxMs: 20 } },
  };
  const cmp = comparePerfTelemetryReports(base, target);
  const fpsRow = cmp.metrics.find((m) => m.metric === 'fps (all)');
  assert.equal(fpsRow.regressed, true);
  const p95Row = cmp.metrics.find((m) => m.metric === 'frame p95 (all)');
  assert.equal(p95Row.regressed, true);
  assert.equal(cmp.subsystems[0].subsystem, 'uiRuntime.sync');
  const table = formatPerfComparisonTable(cmp);
  assert.match(table, /PERF COMPARISON: ubuntu-harness \(linux\) vs windows-ssh \(win32\)/);
  assert.match(table, /uiRuntime\.sync/);
});

test('perf telemetry store ingests, persists, compacts, and reads back snapshots', () => {
  resetPerfTelemetryStoreForTest();
  const dir = makeTmpDir('ag-perf-store-');
  try {
    const res = ingestPerfTelemetrySnapshot(
      { source: 'in-app-probe', hostLabel: 'win-host', platform: 'win32', routeKind: 'home' },
      { dataDir: dir }
    );
    assert.equal(res.ok, true);
    assert.equal(res.storedCount, 1);
    assert.ok(fs.existsSync(path.join(dir, 'perf-telemetry.jsonl')));
    assert.ok(fs.existsSync(path.join(dir, 'perf-telemetry-latest.json')));

    const read = readPerfTelemetryStore({ dataDir: dir, limit: 5 });
    assert.equal(read.ok, true);
    assert.equal(Object.keys(read.latestByHost).length, 1);
    assert.equal(read.recentSnapshots.length, 1);
    assert.equal(read.recentSnapshots[0].hostLabel, 'win-host');

    for (let i = 0; i < 520; i += 1) {
      ingestPerfTelemetrySnapshot({ hostLabel: 'win-host', routeKind: 'home' }, { dataDir: dir });
    }
    const lines = fs.readFileSync(path.join(dir, 'perf-telemetry.jsonl'), 'utf8').split('\n').filter(Boolean);
    assert.ok(lines.length <= 520, `jsonl compacted (got ${lines.length})`);

    recordBackendPerfSpan('unit.span', 4);
    recordBackendPerfSpan('unit.span', 6);
    const snap = getBackendPerfSnapshot();
    assert.equal(snap['unit.span']?.count, 2);

    const cleared = readPerfTelemetryStore({ dataDir: dir, clear: true });
    assert.equal(cleared.cleared, true);
    assert.equal(readPerfTelemetryStore({ dataDir: dir }).recentSnapshots.length, 0);
  } finally {
    resetPerfTelemetryStoreForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/perf-telemetry bridge route accepts POST and serves GET', async () => {
  const h = backendHarness();
  h.resetPerfTelemetryStoreForTest();
  const bad = await h.dispatchBridgeApiRequest('/api/perf-telemetry', 'POST', 'not-an-object');
  assert.equal(bad.status, 400);

  const ok = await h.dispatchBridgeApiRequest('/api/perf-telemetry', 'POST', {
    source: 'in-app-probe',
    hostLabel: 'win-host',
    routeKind: 'conversation',
    agentWorking: true,
  });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).ok, true);

  const got = await h.dispatchBridgeApiRequest('/api/perf-telemetry', 'GET', { limit: 5 });
  assert.equal(got.status, 200);
  const parsed = JSON.parse(got.body);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.recentSnapshots.length, 1);
  assert.equal(parsed.recentSnapshots[0].agentWorking, true);
});

test('prism channel 1 bundle includes the perf probe and compiles', () => {
  const dir = makeTmpDir('ag-perf-bundle-');
  try {
    const res = buildPrismChannel1Expression(
      { palette: 'obsidian', mascot: 'off', wallpaperEnabled: false, language: 'en' },
      { cachePath: path.join(dir, 'cache.json'), forceRecompile: true }
    );
    assert.ok(res.expression.includes('__agPerfProbe'));
    assert.doesNotThrow(() => new vm.Script(res.expression));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('perf-probe.js records spans/counters split by agentWorking and destroys cleanly', () => {
  const code = fs.readFileSync(PERF_PROBE_PATH, 'utf8');
  const ctx = vm.createContext({
    performance,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    Date,
  });
  vm.runInContext(code, ctx);
  const probe = ctx.__agPerfProbe;
  assert.ok(probe, 'probe installed');

  probe.recordSpan('unit.idle', 2);
  probe.setAgentWorking(true);
  probe.recordSpan('unit.idle', 4);
  probe.recordCounter('unit.counter', 3);
  probe.setAgentWorking(false);

  const snap = probe.snapshot();
  assert.equal(snap.schemaVersion, 1);
  assert.equal(snap.subsystems['unit.idle'].count, 2);
  assert.equal(snap.subsystems['unit.idle'].workingCount, 1);
  assert.equal(snap.subsystems['unit.idle'].maxMs, 4);
  assert.equal(snap.counters['unit.counter'].count, 3);
  assert.equal(snap.counters['unit.counter'].workingCount, 3);

  const normalized = normalizePerfTelemetryReport(snap);
  assert.equal(normalized.subsystems['unit.idle'].count, 2);

  probe.resetStats();
  assert.equal(Object.keys(probe.snapshot().subsystems).length, 0);

  probe.destroy();
  assert.equal(ctx.__agPerfProbe, undefined);
});

test('installSidecarPerfTelemetryMessageBridge forwards trusted pushes and ignores others', async () => {
  const { installSidecarPerfTelemetryMessageBridge } = await import('../src/core/appearance.js');
  const prevWindow = globalThis.window;
  const listeners = [];
  const replies = [];
  const fetchCalls = [];
  const parent = {
    postMessage: (payload) => replies.push(payload),
  };
  globalThis.window = {
    parent,
    addEventListener: (type, fn) => {
      if (type === 'message') listeners.push(fn);
    },
    removeEventListener: (type, fn) => {
      const idx = listeners.indexOf(fn);
      if (type === 'message' && idx >= 0) listeners.splice(idx, 1);
    },
    sidecar: {
      fetch: async (url, init) => {
        fetchCalls.push({ url, init });
        return { ok: true, status: 200, json: async () => ({ ok: true, receivedAt: 'now' }) };
      },
    },
  };
  try {
    const stop = installSidecarPerfTelemetryMessageBridge({
      getSidebarPerfStats: () => ({ fetchCount: 7 }),
    });
    assert.equal(listeners.length, 1);

    const snapshot = { hostLabel: 'win-host', routeKind: 'home' };
    // Untrusted source is ignored
    await listeners[0]({
      source: { postMessage() {} },
      origin: 'vscode-file://vscode-app',
      data: { type: PERF_TELEMETRY_MSG_TYPES.push, snapshot },
    });
    // Untrusted origin is ignored
    await listeners[0]({
      source: parent,
      origin: 'https://evil.example.com',
      data: { type: PERF_TELEMETRY_MSG_TYPES.push, snapshot },
    });
    assert.equal(fetchCalls.length, 0);

    await listeners[0]({
      source: parent,
      origin: 'vscode-file://vscode-app',
      data: { type: PERF_TELEMETRY_MSG_TYPES.push, snapshot },
    });
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/perf-telemetry');
    assert.equal(fetchCalls[0].init.method, 'POST');
    const body = JSON.parse(fetchCalls[0].init.body);
    assert.equal(body.hostLabel, 'win-host');
    assert.equal(body.sidebarPerf.fetchCount, 7);
    assert.equal(replies.at(-1).type, PERF_TELEMETRY_MSG_TYPES.ack);
    assert.equal(replies.at(-1).ok, true);

    stop();
    assert.equal(listeners.length, 0);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('perf-telemetry CLI supports --read-sidecar and --compare', () => {
  const dir = makeTmpDir('ag-perf-cli-');
  try {
    const rep = normalizePerfTelemetryReport({
      source: 'in-app-probe',
      hostLabel: 'win-host',
      platform: 'win32',
      routeKind: 'conversation',
      framePacing: { all: { fps: 30, p95FrameMs: 45, frames: 100 } },
    });
    fs.writeFileSync(
      path.join(dir, 'perf-telemetry-latest.json'),
      JSON.stringify({ updatedAt: new Date().toISOString(), latestByHost: { 'win-host': rep } })
    );
    fs.writeFileSync(path.join(dir, 'perf-telemetry.jsonl'), `${JSON.stringify(rep)}\n`);

    const outJson = execFileSync(
      process.execPath,
      [CLI_PATH, '--read-sidecar', '--data-dir', dir, '--json'],
      { cwd: PANEL_DIR, encoding: 'utf8' }
    );
    const parsed = JSON.parse(outJson);
    assert.equal(parsed.hostLabel, 'win-host');

    const human = execFileSync(process.execPath, [CLI_PATH, '--read-sidecar', '--data-dir', dir], {
      cwd: PANEL_DIR,
      encoding: 'utf8',
    });
    assert.match(human, /win-host/);

    const a = path.join(dir, 'a.json');
    const b = path.join(dir, 'b.json');
    fs.writeFileSync(a, JSON.stringify({ perfReport: { ...rep, hostLabel: 'ubuntu-harness', platform: 'linux' } }));
    fs.writeFileSync(b, JSON.stringify({ latestByHost: { 'win-host': rep } }));
    const table = execFileSync(process.execPath, [CLI_PATH, '--compare', a, b], {
      cwd: PANEL_DIR,
      encoding: 'utf8',
    });
    assert.match(table, /PERF COMPARISON: ubuntu-harness \(linux\) vs win-host \(win32\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
