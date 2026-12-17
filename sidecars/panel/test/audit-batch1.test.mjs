import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { isHostTargetCandidate } from '../backend/prism-cdp-host.mjs';
import {
  classifyWindowTargetEndpoint,
  filterVerifiedDesktopHttpTargets,
  parseWindowsNetstatListeningPorts,
  rememberAllowedDynamicOrigin,
} from '../backend/window-bridge.mjs';
import { installPrismHostMessageThemeSync } from '../src/core/appearance.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const panelRoot = path.resolve(__dirname, '..');

test('C1: telemetry-builder pending subagent/swarm uses runCounters instead of undefined runSwarmIdx/runNormalSubIdx', () => {
  const src = fs.readFileSync(path.join(panelRoot, 'backend/telemetry-builder.mjs'), 'utf8');
  assert.equal(/\brunSwarmIdx\b/.test(src), false, 'runSwarmIdx must not be referenced');
  assert.equal(/\brunNormalSubIdx\b/.test(src), false, 'runNormalSubIdx must not be referenced');
  assert.match(src, /\+\+runCounters\.swarm/);
  assert.match(src, /\+\+runCounters\.normal/);
});

test('H1: prism-cdp-host isHostTargetCandidate excludes 2.41.1 sub-views, extensionView, sidecar titles, and parented targets', () => {
  assert.equal(
    isHostTargetCandidate({
      type: 'page',
      title: 'Project - Antigravity',
      url: 'http://127.0.0.1:34265/c/11111111-2222-3333-4444-555555555555',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/main-1',
    }),
    true
  );
  assert.equal(
    isHostTargetCandidate({
      type: 'page',
      title: 'IDE Chat',
      url: 'http://127.0.0.1:41362/c/11111111-2222-3333-4444-555555555555?extensionView=true',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/ext-1',
    }),
    false
  );
  assert.equal(
    isHostTargetCandidate({
      type: 'page',
      title: 'Usage Monitor',
      url: 'http://127.0.0.1:40673/?conversationId=11111111-2222-3333-4444-555555555555',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/sidecar-1',
    }),
    false
  );
  assert.equal(
    isHostTargetCandidate({
      type: 'page',
      title: 'Usage & Speed Monitor',
      url: 'http://127.0.0.1:49999/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/standalone-1',
    }),
    false
  );
  assert.equal(
    isHostTargetCandidate({
      type: 'page',
      parentId: 'main-1',
      title: 'Subframe',
      url: 'http://127.0.0.1:34265/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/sub-1',
    }),
    false
  );
});

test('H2: window-bridge rememberAllowedDynamicOrigin bounds at 64, filterVerifiedDesktopHttpTargets drops non-Hub preview pages, and classifyWindowTargetEndpoint matches HTTP/HTTPS symmetrically', () => {
  const origins = new Set();
  for (let i = 0; i < 80; i += 1) {
    assert.equal(rememberAllowedDynamicOrigin(origins, `http://127.0.0.1:${40000 + i}`), true);
  }
  assert.equal(origins.size, 64);
  assert.equal(origins.has('http://127.0.0.1:40000'), false);
  assert.equal(origins.has('http://127.0.0.1:40079'), true);
  assert.equal(rememberAllowedDynamicOrigin(origins, 'http://example.com:8080'), false);

  const allowed = new Set();
  const httpMain = {
    url: 'http://127.0.0.1:34265/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/main',
  };
  const httpPreview = {
    url: 'http://127.0.0.1:5173/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/preview',
  };
  const probed = new Map([
    [httpMain.webSocketDebuggerUrl, { origin: 'http://127.0.0.1:34265', appConfig: {} }],
    [httpPreview.webSocketDebuggerUrl, { origin: 'http://127.0.0.1:5173', appConfig: null }],
  ]);
  const filtered = filterVerifiedDesktopHttpTargets({
    targets: [httpMain, httpPreview],
    desktopTargets: [httpMain, httpPreview],
    probedByWsUrl: probed,
    localHubInfo: { allPorts: new Set([41000]), httpPorts: new Set(), httpsPorts: new Set([41000]) },
    allowedDynamicOrigins: allowed,
  });
  assert.equal(filtered.rejectedCount, 1);
  assert.equal(filtered.targets.length, 1);
  assert.equal(filtered.targets[0].webSocketDebuggerUrl, httpMain.webSocketDebuggerUrl);
  assert.equal(allowed.has('http://127.0.0.1:34265'), true);
  assert.equal(allowed.has('http://127.0.0.1:5173'), false);

  // Protocol-symmetric classification: local HTTP desktop window must NOT be misclassified as SSH
  // merely because another local process registered an HTTPS port.
  const cls = classifyWindowTargetEndpoint({
    target: { url: 'http://127.0.0.1:34265/c/test', title: 'Antigravity' },
    probedInfo: { origin: 'http://127.0.0.1:34265', csrfToken: '', appConfig: {} },
    localHubInfo: {
      allPorts: new Set([44300]),
      httpPorts: new Set(),
      httpsPorts: new Set([44300]),
      csrfTokens: new Set(['tok-1']),
    },
    confirmedLocalPorts: new Set(),
  });
  assert.equal(cls.isRemote, false);

  // Localized Windows netstat parser handles non-English LISTENING lines via 0.0.0.0:0 / [::]:0
  const pidMap = new Map([['1234', 'desktop'], ['5678', 'ide']]);
  const parsed = parseWindowsNetstatListeningPorts(
    [
      '  TCP    127.0.0.1:53924        0.0.0.0:0              ABHÖREN         1234',
      '  TCP    [::1]:54100            [::]:0                 侦听            5678',
      '  TCP    127.0.0.1:53924        127.0.0.1:60123        ESTABLISHED     1234',
    ].join('\r\n'),
    pidMap
  );
  assert.deepEqual(parsed, [
    { product: 'desktop', port: 53924 },
    { product: 'ide', port: 54100 },
  ]);
});

test('H3: host-workbench-enhancer does not hijack AGY 2.40.0 scroll-to-top .agy-scroll-bottom button', () => {
  const src = fs.readFileSync(path.join(panelRoot, 'prism/host-workbench-enhancer.js'), 'utf8');
  assert.match(src, /function isScrollTopBtn\(el\)/);
  assert.match(src, /if \(!isScrollTopBtn\(sb\) && runFastScrollToBottom\(sb\)\)/);
  assert.match(src, /L480-780/);
});

test('H4: home-studio-panel and ui-runtime read canonical __AGUsageMonitorBridge global', async () => {
  const homeSrc = fs.readFileSync(path.join(panelRoot, 'prism/home-studio-panel.js'), 'utf8');
  const uiSrc = fs.readFileSync(path.join(panelRoot, 'prism/ui-runtime.js'), 'utf8');
  assert.match(homeSrc, /__AGUsageMonitorBridge/);
  assert.match(uiSrc, /__AGUsageMonitorBridge/);

  const usageCoreSrc = fs.readFileSync(path.join(panelRoot, 'prism/usage-core.js'), 'utf8');
  const pendingCalls = [];
  const sandboxWin = {
    __AGUsageMonitorBridge: { endpointId: 'remote:canonical-ssh' },
    __agPrismHomeCall(raw) {
      pendingCalls.push(JSON.parse(raw));
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    setTimeout,
    clearTimeout,
  };
  const sandbox = {
    window: sandboxWin,
    globalThis: null,
    document: {
      documentElement: { setAttribute() {}, removeAttribute() {}, getAttribute: () => '' },
      body: { className: '' },
      querySelector: () => null,
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, addEventListener() {} }),
    },
    setTimeout,
    clearTimeout,
    Map,
    Set,
    Promise,
    Date,
    Math,
    JSON,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Error,
    CustomEvent: class CustomEvent { constructor(type) { this.type = type; } },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(usageCoreSrc, sandbox);
  vm.runInNewContext(homeSrc, sandbox);
  const ctl = sandbox.__agPrismHomeStudioPanel.createHomeStudioPanelController({
    usageCore: sandbox.__agCsUsageCore,
    isDestroyed: () => false,
    getHomeLayout: () => 'studio',
    getLang: () => 'en',
    uiText: () => ({}),
    getDisplayName: () => 'Test',
    ensureHooks: () => null,
    canMountRealCanvas: () => false,
    setAttrIfChanged: () => {},
    runGuardedMut: (fn) => fn(),
  });
  try {
    const p1 = ctl.refreshUsageRollup(false);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(pendingCalls.length, 1);
    const makeSnap = (sessions) => ({
      ok: true,
      scope: 'remote-sidecar',
      rollup: {
        sessions,
        activeSessions: sessions,
        archivedSessions: 0,
        hasArchived: false,
        subagentSessions: 0,
        calls: sessions,
        tokens: sessions * 1000,
        mainTokens: sessions * 1000,
        subagentTokens: 0,
        totalInput: sessions * 800,
        cacheReadTokens: sessions * 400,
        cacheHitRate: 0.5,
        activeDays: 1,
        peakHour: '1 PM',
        model: 'Gemini 4 Neon',
        grid: { cells: [], peak: 0 },
        models: [],
        modelDays: [],
        workspaces: [],
      },
      quotas: { groups: [] },
    });
    sandboxWin.__agPrismHomeResolve(pendingCalls[0].id, makeSnap(10));
    await p1;

    // Changing __AGUsageMonitorBridge.endpointId must change cache key and trigger fresh fetch
    sandboxWin.__AGUsageMonitorBridge.endpointId = 'remote:canonical-ssh-2';
    const p2 = ctl.refreshUsageRollup(false);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(pendingCalls.length, 2);
    sandboxWin.__agPrismHomeResolve(pendingCalls[1].id, makeSnap(20));
    await p2;
  } finally {
    ctl.dispose();
  }
});

test('H5: installPrismHostMessageThemeSync accepts theme-change from trusted parent and rejects untrusted origins/sources', () => {
  const attrs = new Map();
  const styles = new Map();
  const winListeners = new Map();
  const docListeners = new Map();
  const rootEl = {
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    hasAttribute: (k) => attrs.has(k),
    style: {
      getPropertyValue: (k) => styles.get(k) || '',
      setProperty: (k, v) => styles.set(k, String(v)),
      removeProperty: (k) => styles.delete(k),
    },
  };
  const fakeParent = { postMessage() {} };
  const fakeWindow = {
    parent: fakeParent,
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, new Set());
      winListeners.get(t).add(fn);
    },
    removeEventListener: (t, fn) => winListeners.get(t)?.delete(fn),
  };
  const fakeDocument = {
    documentElement: rootEl,
    visibilityState: 'visible',
    hidden: false,
    hasFocus: () => true,
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, new Set());
      docListeners.get(t).add(fn);
    },
    removeEventListener: (t, fn) => docListeners.get(t)?.delete(fn),
  };

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = fakeWindow;
  globalThis.document = fakeDocument;
  try {
    const cleanup = installPrismHostMessageThemeSync();
    const msgHandlers = [...(winListeners.get('message') || [])];
    assert.equal(msgHandlers.length, 1);

    // Untrusted external origin must be ignored
    msgHandlers[0]({
      source: fakeParent,
      origin: 'https://evil.example.com',
      data: { type: 'theme-change', payload: { themeType: 'light', palette: 'warm' } },
    });
    assert.equal(rootEl.getAttribute('data-color-scheme'), null);

    // Untrusted sibling source must be ignored
    msgHandlers[0]({
      source: { other: true },
      origin: 'http://127.0.0.1:34265',
      data: { type: 'theme-change', payload: { themeType: 'light', palette: 'warm' } },
    });
    assert.equal(rootEl.getAttribute('data-color-scheme'), null);

    // Trusted parent on IPv6 loopback [::1] with theme-change payload applies theme & vars
    msgHandlers[0]({
      source: fakeParent,
      origin: 'http://[::1]:34265',
      data: {
        type: 'theme-change',
        payload: {
          themeType: 'light',
          palette: 'claude',
          lightPreset: 'alabaster',
          cssVariables: { '--background': '#f7f5f2', '--not-allowed': 'red' },
        },
      },
    });
    assert.equal(rootEl.getAttribute('data-color-scheme'), 'light');
    assert.equal(rootEl.getAttribute('data-prism-palette'), 'warm');
    assert.equal(rootEl.getAttribute('data-prism-light-preset'), 'alabaster');
    assert.equal(styles.get('--background'), '#f7f5f2');
    assert.equal(styles.has('--not-allowed'), false);

    cleanup();
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});
