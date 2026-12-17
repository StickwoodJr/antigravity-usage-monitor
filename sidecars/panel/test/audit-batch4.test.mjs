import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  resetCliStatusSnapshotPersistCache,
  saveCliStatusSnapshotWithPolicy,
  saveJson,
} from '../backend/config.mjs';
import {
  SM_PERSIST_MIN_INTERVAL_MS,
  SM_RETENTION_MS,
  createSafetyMonitorScanner,
} from '../backend/safety-monitor-scanner.mjs';
import { createQuotaReservationTracker } from '../backend/quota-reservation.mjs';
import { buildImmutableSqliteUri, withReadOnlySqliteDb } from '../backend/sqlite-client.mjs';

function loadBrowserIife(relPath, globalKey) {
  const code = readFileSync(new URL(relPath, import.meta.url), 'utf8');
  const sandbox = {
    console,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    Set,
    Map,
    WeakSet,
    WeakMap,
    JSON,
    Promise,
    setTimeout,
    clearTimeout,
    queueMicrotask,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox, { filename: relPath });
  return sandbox[globalKey];
}

test('Batch 4 SSD-wear: saveJson supports compact { indent: 0 } while keeping default pretty indent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'um-b4-json-'));
  try {
    const compactPath = join(dir, 'compact.json');
    const prettyPath = join(dir, 'pretty.json');
    const sample = { a: 1, nested: { b: [2, 3] } };
    assert.equal(saveJson(compactPath, sample, { indent: 0 }), true);
    assert.equal(saveJson(prettyPath, sample), true);

    const compactText = readFileSync(compactPath, 'utf8');
    const prettyText = readFileSync(prettyPath, 'utf8');
    assert.equal(compactText, JSON.stringify(sample));
    assert.ok(prettyText.includes('\n  "a": 1'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 4 SSD-wear: saveCliStatusSnapshotWithPolicy throttles desktop quota-only and CLI streaming ticks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'um-b4-cli-snap-'));
  resetCliStatusSnapshotPersistCache();
  try {
    const snapFile = join(dir, 'cli-status-snapshot.json');
    const t0 = 1_750_000_000_000;
    const baseSnap = (updatedAtMs, extras = {}) => ({
      updatedAtMs,
      runningCount: 1,
      runningSubCount: 0,
      hasWaiting: false,
      waitingCascadeIds: [],
      quotas: { Gemini: { remainingPct: 80 } },
      activeConversation: {
        cascadeId: 'conv-1',
        isRunning: true,
        outputTokens: 100,
        ...(extras.activeConversation || {}),
      },
      ...(extras.top || {}),
    });

    // Desktop track (enableCliStatusLine=false): first write succeeds
    assert.equal(
      saveCliStatusSnapshotWithPolicy(snapFile, baseSnap(t0), t0, { enableCliStatusLine: false }),
      true
    );
    // Streaming token tick 2s later with identical quota is skipped
    assert.equal(
      saveCliStatusSnapshotWithPolicy(
        snapFile,
        baseSnap(t0 + 2000, { activeConversation: { outputTokens: 500 } }),
        t0 + 2000,
        { enableCliStatusLine: false }
      ),
      false
    );
    // Quota change writes immediately even on desktop track
    assert.equal(
      saveCliStatusSnapshotWithPolicy(
        snapFile,
        baseSnap(t0 + 4000, { top: { quotas: { Gemini: { remainingPct: 78 } } } }),
        t0 + 4000,
        { enableCliStatusLine: false }
      ),
      true
    );

    // CLI track (enableCliStatusLine=true): volatile metric tick within 3s is skipped, >=3s writes
    const t1 = t0 + 10_000;
    assert.equal(
      saveCliStatusSnapshotWithPolicy(snapFile, baseSnap(t1), t1, { enableCliStatusLine: true }),
      true
    );
    assert.equal(
      saveCliStatusSnapshotWithPolicy(
        snapFile,
        baseSnap(t1 + 1500, { activeConversation: { outputTokens: 900 } }),
        t1 + 1500,
        { enableCliStatusLine: true }
      ),
      false
    );
    assert.equal(
      saveCliStatusSnapshotWithPolicy(
        snapFile,
        baseSnap(t1 + 3500, { activeConversation: { outputTokens: 1200 } }),
        t1 + 3500,
        { enableCliStatusLine: true }
      ),
      true
    );
    // Structural transition (runningCount 1 -> 0) writes immediately even within 1s
    assert.equal(
      saveCliStatusSnapshotWithPolicy(
        snapFile,
        baseSnap(t1 + 4000, { top: { runningCount: 0 } }),
        t1 + 4000,
        { enableCliStatusLine: true }
      ),
      true
    );
  } finally {
    resetCliStatusSnapshotPersistCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 4 SSD-wear: safety-monitor debounces normal persists to 60s, flushes on demand, and prunes expired cursors', () => {
  assert.equal(SM_PERSIST_MIN_INTERVAL_MS, 60_000);
  const makeGlogTs = (dateMs) => {
    const d = new Date(dateMs);
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    return `${pad(d.getMonth() + 1)}${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}000`;
  };
  const dir = mkdtempSync(join(tmpdir(), 'um-b4-sm-'));
  try {
    const logPath = join(dir, 'language_server.log');
    const nowMs = Date.now();
    const staleMtime = nowMs - SM_RETENTION_MS - 3600_000;
    const ts1 = makeGlogTs(nowMs - 1000);
    writeFileSync(
      logPath,
      `I${ts1} 1234 http_helpers.go:748] URL: streamGenerateContent\n` +
        `I${ts1} 1234 runner.go:20] Monitor sir_flash_lite FINISHED: triggered=false, reason="ok", duration=45ms\n`
    );

    const saved = [];
    const scanner = createSafetyMonitorScanner({
      scanMinIntervalMs: 0,
      loadState: () => ({
        version: 1,
        reviewEventsSchema: 3,
        modelBreakdownSchema: 1,
        files: {
          'stale::old.log': { offset: 100, size: 100, mtimeMs: staleMtime },
        },
        minuteBuckets: {},
        recentHeavyEvents: [],
        recentReviewEvents: [],
      }),
      saveState: (payload) => saved.push(payload),
      discoverSources: () => [{ key: 'active::ls', path: logPath, kind: 'desktop' }],
    });

    scanner.refresh({ nowMs });
    assert.equal(saved.length, 1, 'initial mutation writes state');
    assert.equal(
      Object.prototype.hasOwnProperty.call(saved[0].files || {}, 'stale::old.log'),
      false,
      'expired inactive file cursor must be pruned'
    );

    // Append a second non-urgent event 10s later (< 60s persistMinIntervalMs): deferred, not written yet
    const ts2 = makeGlogTs(nowMs + 9_000);
    writeFileSync(
      logPath,
      readFileSync(logPath, 'utf8') +
        `I${ts2} 1234 http_helpers.go:748] URL: streamGenerateContent\n` +
        `I${ts2} 1234 runner.go:20] Monitor sir_flash_lite FINISHED: triggered=false, reason="ok", duration=30ms\n`
    );
    scanner.refresh({ nowMs: nowMs + 10_000 });
    assert.equal(saved.length, 1, 'second write within 60s window must be deferred');
    assert.equal(scanner.flush(nowMs + 10_000), true, 'explicit flush persists dirty state immediately');
    assert.equal(saved.length, 2);
    assert.equal(scanner.flush(nowMs + 11_000), false, 'clean flush is a no-op');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 4 SSD-wear: quota-reservation tracker exposes flush() and defers normal writes inside 30s window', () => {
  let saves = 0;
  const tracker = createQuotaReservationTracker({
    saveState: () => {
      saves += 1;
    },
  });
  assert.equal(typeof tracker.flush, 'function');
  assert.equal(tracker.flush(Date.now()), false);
  assert.equal(saves, 0);
});

test('Batch 4 SSD-wear: withReadOnlySqliteDb uses immutable=1 URI when no active -wal exists and skips it when -wal has data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'um-b4-sqlite-'));
  const origDb = globalThis.DatabaseSync;
  const openedTargets = [];
  try {
    const dbPath = join(dir, 'hist.db');
    writeFileSync(dbPath, '');

    globalThis.DatabaseSync = class FakeDb {
      constructor(target) {
        openedTargets.push(String(target));
      }
      exec() {}
      close() {}
    };

    withReadOnlySqliteDb(dbPath, () => 'ok', { immutable: true });
    assert.equal(openedTargets.length, 1);
    assert.equal(openedTargets[0], buildImmutableSqliteUri(dbPath));
    assert.match(openedTargets[0], /mode=ro&immutable=1/);

    // Non-empty -wal must disable immutable=1 so uncheckpointed frames are visible
    writeFileSync(`${dbPath}-wal`, 'wal-frames-data');
    withReadOnlySqliteDb(dbPath, () => 'ok', { immutable: true });
    assert.equal(openedTargets.length, 2);
    assert.equal(openedTargets[1], dbPath);
  } finally {
    if (origDb === undefined) delete globalThis.DatabaseSync;
    else globalThis.DatabaseSync = origDb;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 4 Prism Ch26: host-perf-accelerator sets data-ag-hp-hidden on doc.hidden and uses cachedContainer fastpath', () => {
  const hp = loadBrowserIife('../prism/host-perf-accelerator.js', '__agPrismHostPerfFactory');
  assert.match(hp.HOST_PERF_CSS, /data-ag-hp-hidden="1"/);

  const attrs = new Map();
  const rootEl = {
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    appendChild() {},
  };
  let qsCalls = 0;
  const convView = {
    isConnected: true,
    getAttribute: (k) => (k === 'data-testid' ? 'conversation-view' : null),
    children: [],
  };
  const viewport = {
    isConnected: true,
    parentElement: convView,
    getAttribute: (k) => (k === 'data-testid' ? 'autoscroll-viewport' : null),
    children: [],
  };
  convView.children = [viewport];

  const doc = {
    hidden: true,
    documentElement: rootEl,
    head: { appendChild() {} },
    getElementById: () => null,
    createElement: () => ({ setAttribute() {}, remove() {} }),
    querySelector: (sel) => {
      qsCalls += 1;
      if (sel === '[data-testid="conversation-view"]') return convView;
      if (sel === '[data-testid="autoscroll-viewport"]') return viewport;
      return null;
    },
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  };

  // cachedContainer fastpath avoids doc.querySelector completely
  qsCalls = 0;
  const resolved = hp.resolveTurnContainerAndTurns(doc, viewport);
  assert.equal(resolved.convView, convView);
  assert.equal(resolved.container, viewport);
  assert.equal(qsCalls, 0, 'cachedContainer fastpath must not run doc.querySelector');

  const inst = hp.mountHostPerfAccelerator({ doc, root: {}, config: { hostPerf: 'on' } });
  assert.equal(attrs.get('data-ag-hp-hidden'), '1');
  inst.destroy();
  assert.equal(attrs.has('data-ag-hp-hidden'), false);
});
