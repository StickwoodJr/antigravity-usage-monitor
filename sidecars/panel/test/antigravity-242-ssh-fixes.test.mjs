import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { doesSqliteSigMatchRpcSig } from '../backend/local-scanner.mjs';
import { getLocalHubPorts } from '../backend/ls-discovery.mjs';
import { formatGenericModelSlug, resolveModelInfo } from '../backend/model-pricing.mjs';
import { normalizeFullSettings } from '../backend/settings-schema.mjs';
import {
  extractRemoteHostMetadata,
  classifyWindowTargetEndpoint,
  buildWindowDirectPluginSidecarHomeSnapshotExpression,
  buildSafeLocalWindowAutoCloseCheckExpression,
  createWindowBridgeController,
} from '../backend/window-bridge.mjs';
import { buildPrismHomeSnapshot, warmRemoteSidecarHomeSnapshot } from '../backend/prism-home-adapter.mjs';
import { registerRemoteEndpoint, clearRemoteEndpointRegistry } from '../backend/endpoint-registry.mjs';

test('doesSqliteSigMatchRpcSig matches sqlite-written cache signatures under Node 20 without sqlite', () => {
  const sqliteSig =
    'v10-model-identity:sqlite:111:2026-12-19T21:20:14.680009756Z:1797715214679:1310720|0:0';
  const rpcSigSame = 'v10-model-identity:111:2026-12-19T21:20:14.680009756Z';
  const rpcSigDifferentSteps = 'v10-model-identity:112:2026-12-19T21:20:14.680009756Z';
  const diskSig = 'v10-model-identity:disk:1797715214679';

  assert.equal(doesSqliteSigMatchRpcSig(sqliteSig, rpcSigSame), true);
  assert.equal(doesSqliteSigMatchRpcSig(sqliteSig, rpcSigDifferentSteps), false);
  assert.equal(doesSqliteSigMatchRpcSig(sqliteSig, diskSig), false);
  assert.equal(doesSqliteSigMatchRpcSig(rpcSigSame, rpcSigSame), false);
});

test('getLocalHubPorts discovers Antigravity 2.42 ls_*.json daemon files with httpsPort=0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-ls-disc-'));
  try {
    writeFileSync(
      join(dir, 'ls_14b5b8b4e06bc747.json'),
      JSON.stringify({
        pid: process.pid,
        httpsPort: 0,
        httpPort: 36727,
        lspPort: 0,
        lsVersion: '2.42.0',
        csrfToken: 'tok-242-live',
      })
    );
    const info = getLocalHubPorts({ daemonDirs: [dir], isPidAliveFn: () => true });
    assert.equal(info.allPorts.has(36727), true);
    assert.equal(info.httpPorts.has(36727), true);
    assert.equal(info.httpsPorts.has(0), false);
    assert.equal(info.csrfTokens.has('tok-242-live'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Gemini Helium models resolve family, label, and placeholder mappings', () => {
  assert.equal(formatGenericModelSlug('gemini-helium-medium'), 'Gemini Helium (Medium)');
  assert.equal(formatGenericModelSlug('gemini-helium-xhigh'), 'Gemini Helium (XHigh)');
  assert.equal(formatGenericModelSlug('gemini-helium'), 'Gemini Helium');
  const slugInfo = resolveModelInfo('gemini-helium-medium');
  assert.equal(slugInfo.family, 'Gemini');
  assert.equal(slugInfo.shortName, 'helium');
  const m556 = resolveModelInfo('MODEL_PLACEHOLDER_M556');
  assert.equal(m556.family, 'Gemini');
  assert.match(m556.label, /Gemini Helium \(High\)/i);
  const m559 = resolveModelInfo('MODEL_PLACEHOLDER_M559');
  assert.match(m559.label, /Gemini Helium \(XHigh\)/i);
});

test('extractRemoteHostMetadata and classifyWindowTargetEndpoint resolve real SSH host from window.sshRemote and parentheses title', () => {
  const metaApi = extractRemoteHostMetadata(null, 'Antigravity', {
    kind: 'ssh',
    currentHost: 'antigravity-vm',
  });
  assert.equal(metaApi.hasExplicitRemoteFlag, true);
  assert.equal(metaApi.stableHostKey, 'antigravity-vm');
  assert.equal(metaApi.hostLabel, 'antigravity-vm');

  const metaParen = extractRemoteHostMetadata(null, 'Antigravity (SSH: antigravity-vm)', null);
  assert.equal(metaParen.hasExplicitRemoteFlag, true);
  assert.equal(metaParen.stableHostKey, 'antigravity-vm');
  assert.equal(metaParen.hostLabel, 'antigravity-vm');

  const cls = classifyWindowTargetEndpoint({
    target: { url: 'http://127.0.0.1:36727/', title: 'Antigravity' },
    probedInfo: {
      origin: 'http://127.0.0.1:36727',
      title: 'Antigravity',
      sshRemote: { kind: 'ssh', currentHost: 'antigravity-vm' },
    },
    localHubInfo: { allPorts: new Set([41234]), httpPorts: new Set([41234]), httpsPorts: new Set(), csrfTokens: new Set() },
    confirmedLocalPorts: new Set(),
  });
  assert.equal(cls.isRemote, true);
  assert.equal(cls.stableHostKey, 'antigravity-vm');
  assert.equal(cls.hostLabel, 'antigravity-vm');
});

test('buildWindowDirectPluginSidecarHomeSnapshotExpression queries GetSidecars and fetches plugin:// snapshot', async () => {
  const expr = buildWindowDirectPluginSidecarHomeSnapshotExpression({
    range: 'all',
    workspace: 'all',
    includeArchived: true,
    timeoutMs: 3000,
  });

  const fetchedUrls = [];
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  try {
    globalThis.window = { __APP_CONFIG__: { csrfToken: 'csrf-1' } };
    globalThis.fetch = async (url) => {
      fetchedUrls.push(String(url));
      if (String(url).includes('GetSidecars')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sidecars: [
              {
                sidecarId: 'usage-monitor/panel',
                webPort: 44103,
                baseUrl: 'http://127.0.0.1:36881/?token=gw-tok-99',
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          scope: 'local',
          hostMeta: { hostname: 'antigravity-vm', isHeadlessRemote: true },
          rollup: { sessions: 42, calls: 1200, tokens: 9000000, models: [], workspaces: [], grid: [], modelDays: [] },
        }),
      };
    };

    const res = await eval(expr);
    assert.equal(res.ok, true);
    assert.equal(res.data.rollup.sessions, 42);
    assert.equal(fetchedUrls.length, 2);
    assert.match(
      fetchedUrls[1],
      /^plugin:\/\/usage-monitor--panel-44103\/api\/prism\/home-snapshot\?.*token=gw-tok-99/
    );
  } finally {
    globalThis.window = origWindow;
    globalThis.fetch = origFetch;
  }
});

test('buildPrismHomeSnapshot falls back to remote disk cache even when force=true and remote invoker returns null', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'ag-home-disk-'));
  clearRemoteEndpointRegistry();
  try {
    mkdirSync(cacheDir, { recursive: true });
    const ep = registerRemoteEndpoint({
      origin: 'http://127.0.0.1:36727',
      baseUrl: 'http://127.0.0.1:36727',
      csrfToken: '',
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh1',
      label: 'antigravity-vm',
      stableHostKey: 'antigravity-vm',
    });

    const nowMs = Date.now();
    // Seed via a successful remote-sidecar call, then simulate startup with a fresh endpoint & force=true
    const liveSnap = await buildPrismHomeSnapshot({
      range: 'all',
      workspace: 'all',
      includeArchived: true,
      endpoint: ep,
      remoteHomeCacheDir: cacheDir,
      remoteSidecarInvoker: async () => ({
        ok: true,
        hostMeta: { hostname: 'antigravity-vm', isHeadlessRemote: true },
        rollup: { sessions: 77, activeSessions: 70, archivedSessions: 7, calls: 500, tokens: 1234567, models: [], workspaces: [], grid: [], modelDays: [] },
      }),
    });
    assert.equal(liveSnap.scope, 'remote-sidecar');
    assert.equal(liveSnap.rollup.sessions, 77);

    // Wait briefly for async disk write
    await new Promise((r) => setTimeout(r, 80));

    // Clear in-memory cache to simulate fresh startup and call with force=true while invoker returns null
    ep.remoteSidecarHomeCache.clear();
    ep.remoteSidecarHomeDiskHydrated = false;
    const fallbackSnap = await buildPrismHomeSnapshot({
      range: 'all',
      workspace: 'all',
      includeArchived: true,
      force: true,
      endpoint: ep,
      remoteHomeCacheDir: cacheDir,
      remoteSidecarInvoker: async () => null,
    });
    assert.equal(fallbackSnap.scope, 'remote-sidecar');
    assert.equal(fallbackSnap.fromDiskCache, true);
    assert.equal(fallbackSnap.rollup.sessions, 77);
  } finally {
    clearRemoteEndpointRegistry();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('autoCloseLocalWindowOnSsh schema defaults false and buildSafeLocalWindowAutoCloseCheckExpression enforces safety guards', () => {
  assert.equal(normalizeFullSettings({}).autoCloseLocalWindowOnSsh, false);
  assert.equal(normalizeFullSettings({ autoCloseLocalWindowOnSsh: true }).autoCloseLocalWindowOnSsh, true);

  const expr = buildSafeLocalWindowAutoCloseCheckExpression();
  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  try {
    // 1. Safe idle startup home
    globalThis.window = { location: { pathname: '/' }, sshRemote: { kind: 'local' } };
    globalThis.document = { querySelectorAll: () => [] };
    assert.equal(eval(expr).safe, true);

    // 2. Refuses if inside a conversation
    globalThis.window = {
      location: { pathname: '/c/6b97ca13-d4ba-4ec6-826b-e0043af151d6' },
      sshRemote: { kind: 'local' },
    };
    assert.equal(eval(expr).safe, false);
    assert.equal(eval(expr).reason, 'in_conversation');

    // 3. Refuses if an SSH window
    globalThis.window = { location: { pathname: '/' }, sshRemote: { kind: 'ssh' } };
    assert.equal(eval(expr).safe, false);
    assert.equal(eval(expr).reason, 'is_ssh_window');

    // 4. Refuses if a modal dialog or SSH connection error dialog is visible
    globalThis.window = { location: { pathname: '/' }, sshRemote: { kind: 'local' } };
    globalThis.document = {
      querySelectorAll: (sel) =>
        sel.includes('dialog')
          ? [
              {
                getAttribute: (k) => (k === 'aria-modal' ? 'true' : 'dialog'),
                getBoundingClientRect: () => ({ width: 400, height: 220 }),
                textContent: 'SSH connection failed',
              },
            ]
          : [],
    };
    assert.equal(eval(expr).safe, false);
    assert.equal(eval(expr).reason, 'dialog_open');

    // 4b. Non-modal promo card ("Introducing Gemini Helium") does NOT block auto-close
    globalThis.document = {
      querySelectorAll: (sel) =>
        sel.includes('dialog')
          ? [
              {
                getAttribute: (k) => (k === 'role' ? 'dialog' : ''),
                getBoundingClientRect: () => ({ width: 320, height: 140 }),
                textContent: 'Introducing Gemini Helium',
              },
            ]
          : [],
    };
    assert.equal(eval(expr).safe, true);

    // 5. Refuses if visible composer has unsent draft text
    globalThis.document = {
      querySelectorAll: (sel) =>
        sel.includes('textarea')
          ? [
              {
                value: 'hello draft',
                getAttribute: () => '',
                getBoundingClientRect: () => ({ width: 300, height: 48 }),
              },
            ]
          : [],
    };
    assert.equal(eval(expr).safe, false);
    assert.equal(eval(expr).reason, 'draft_present');

    // 5b. Zero-width space / placeholder / hidden textarea do NOT block auto-close
    globalThis.document = {
      querySelectorAll: (sel) =>
        sel.includes('textarea')
          ? [
              {
                textContent: '\u200B\uFEFF  ',
                getAttribute: () => '',
                getBoundingClientRect: () => ({ width: 300, height: 48 }),
              },
              {
                textContent: 'How can I help you today?',
                getAttribute: (k) => (k === 'aria-placeholder' ? 'How can I help you today?' : ''),
                getBoundingClientRect: () => ({ width: 300, height: 48 }),
              },
              {
                value: 'hidden clipboard helper',
                getAttribute: () => '',
                getBoundingClientRect: () => ({ width: 0, height: 0 }),
              },
            ]
          : [],
    };
    assert.equal(eval(expr).safe, true);
  } finally {
    globalThis.window = origWin;
    globalThis.document = origDoc;
  }
});

test('warmRemoteSidecarHomeSnapshot syncs and hydrates remoteSidecarSettings.autoCloseLocalWindowOnSsh across restarts', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'ag-remote-autoclose-'));
  clearRemoteEndpointRegistry();
  try {
    mkdirSync(cacheDir, { recursive: true });
    const ep1 = registerRemoteEndpoint({
      origin: 'http://127.0.0.1:36727',
      baseUrl: 'http://127.0.0.1:36727',
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh1',
      label: 'antigravity-vm',
      stableHostKey: 'antigravity-vm',
    });

    await warmRemoteSidecarHomeSnapshot(ep1, {
      remoteHomeCacheDir: cacheDir,
      ranges: ['all'],
      remoteSidecarInvoker: async () => ({
        ok: true,
        hostMeta: { hostname: 'antigravity-vm', isHeadlessRemote: true },
        rollup: { sessions: 12, calls: 50, tokens: 10000, models: [], workspaces: [], grid: [], modelDays: [] },
        settings: { autoCloseLocalWindowOnSsh: true },
      }),
    });
    assert.equal(ep1.remoteSidecarSettings?.autoCloseLocalWindowOnSsh, true);

    // Simulate restart on Windows: fresh endpoint hydrates remoteSidecarSettings synchronously from disk
    clearRemoteEndpointRegistry();
    const ep2 = registerRemoteEndpoint({
      origin: 'http://127.0.0.1:41111',
      baseUrl: 'http://127.0.0.1:41111',
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh2',
      label: 'antigravity-vm',
      stableHostKey: 'antigravity-vm',
    });
    await warmRemoteSidecarHomeSnapshot(ep2, {
      remoteHomeCacheDir: cacheDir,
      ranges: ['all'],
      remoteSidecarInvoker: async () => null,
    });
    assert.equal(ep2.remoteSidecarSettings?.autoCloseLocalWindowOnSsh, true);
  } finally {
    clearRemoteEndpointRegistry();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('invokeRemoteSidecarHomeSnapshot reaches Tier 2.5 direct plugin:// when no sidecar iframe is mounted', async () => {
  clearRemoteEndpointRegistry();
  try {
    const ep = registerRemoteEndpoint({
      origin: 'http://127.0.0.1:36727',
      baseUrl: 'http://127.0.0.1:36727',
      csrfToken: '',
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-main',
      label: 'antigravity-vm',
      stableHostKey: 'antigravity-vm',
    });

    const evalCalls = [];
    const bridge = createWindowBridgeController({
      getSettingsFn: () => ({ enableWindowOverlay: true }),
      getBundleVersionFn: () => '1',
      localHostname: 'windows-laptop',
      evaluateOnTargetFn: async (wsUrl, expr) => {
        evalCalls.push({ wsUrl, isDirectPlugin: expr.includes('GetSidecars') });
        if (expr.includes('GetSidecars')) {
          return {
            result: {
              result: {
                value: {
                  ok: true,
                  data: {
                    ok: true,
                    hostMeta: { hostname: 'antigravity-vm', isHeadlessRemote: true },
                    rollup: { sessions: 88, calls: 999, tokens: 555555 },
                  },
                },
              },
            },
          };
        }
        return { result: { result: { value: { ok: false, noFrames: true } } } };
      },
    });

    const snap = await bridge.invokeRemoteSidecarHomeSnapshot(ep, { range: 'all' }, 5000);
    assert.ok(snap);
    assert.equal(snap.rollup.sessions, 88);
    assert.equal(evalCalls.some((c) => c.isDirectPlugin), true);
  } finally {
    clearRemoteEndpointRegistry();
  }
});
