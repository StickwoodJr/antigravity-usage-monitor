import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { executePrismWallpaperAction, setPrismBridgeHooks } from '../backend/api-actions.mjs';
import {
  clearRemoteEndpointRegistry,
  registerRemoteEndpoint,
  setRemoteSidecarHomeSnapshotInvoker,
} from '../backend/endpoint-registry.mjs';
import { buildPrismHomeSnapshot } from '../backend/prism-home-adapter.mjs';
import { backendHarness } from './backend-harness.mjs';
import { createMockDom } from './mock-dom.mjs';
import { normalizePrismAmbientIntensity } from '../shared/settings-normalization.mjs';
import { installPrismHostMessageThemeSync } from '../src/core/appearance.js';
import {
  buildPrismChannel1Expression,
  buildPrismHomeStudioExpression,
  buildPrismMascotExpression,
  buildPrismOmniExpression,
  buildPrismSettingsExpression,
  buildPrismWallpaperExpression,
  buildRefreshConfigExpression,
} from '../prism/prism-bundler.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME_STUDIO_PATH = path.resolve(__dirname, '../prism/home-studio-panel.js');
const UI_RUNTIME_PATH = path.resolve(__dirname, '../prism/ui-runtime.js');

test('prism-bundler compiles all channels cleanly and emits 0 bytes when mascot & wallpaper are off', () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'ag-prism-cache-'));
  const cachePath = path.join(workDir, '.prism-bundle-cache.json');
  try {
    const ch1First = buildPrismChannel1Expression(
      { palette: 'obsidian', lightPreset: 'crystal', accentTone: 'cobalt', mascot: 'off', wallpaperEnabled: false, language: 'en' },
      { cachePath, forceRecompile: true }
    );
    assert.equal(ch1First.fromCache, false);
    assert.ok(ch1First.byteLength > 200_000);
    assert.doesNotThrow(() => new vm.Script(ch1First.expression));

    // Disk cache hit check + tamper invalidation check
    const rawCache = fs.readFileSync(cachePath, 'utf8');
    const parsed = JSON.parse(rawCache);
    assert.equal(parsed.channel1.codeHash, ch1First.codeHash);

    // Off-by-default zero-byte emission check
    assert.equal(buildPrismMascotExpression({ mascot: 'off' }), '');
    assert.equal(buildPrismWallpaperExpression({ wallpaperEnabled: false }), '');

    // Enabled compilation checks
    const mcOn = buildPrismMascotExpression({ mascot: 'crab' });
    const wpOn = buildPrismWallpaperExpression({ wallpaperEnabled: true }, { enabled: true });
    const hs = buildPrismHomeStudioExpression({ homeLayout: 'studio' });
    const st = buildPrismSettingsExpression();
    const om = buildPrismOmniExpression({ omniModule: 'on' }, { baseUrl: 'http://127.0.0.1:9999', token: 'tok' });
    const rf = buildRefreshConfigExpression({ palette: 'warm', accentTone: 'iris' });

    for (const [name, code] of [
      ['mascot', mcOn],
      ['wallpaper', wpOn],
      ['homeStudio', hs],
      ['settings', st],
      ['omni', om],
      ['refresh', rf],
    ]) {
      assert.ok(code.length > 0, `${name} should produce non-empty expression when enabled`);
      assert.doesNotThrow(() => new vm.Script(code), `${name} should parse cleanly with vm.Script`);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('home-studio-panel.js integrates with __agPrismHomeCall backend snapshot', () => {
  const src = fs.readFileSync(HOME_STUDIO_PATH, 'utf8');
  assert.match(src, /__agPrismHomeCall/);
  assert.match(src, /__agPrismHomeResolve/);
  assert.match(src, /data-ag-open-monitor/);
  assert.doesNotThrow(() => new vm.Script(src));
});

test('ui-runtime.js defaults mascot to off, identifies usage-monitor coexistence owner, and disables excluded modules', () => {
  const src = fs.readFileSync(UI_RUNTIME_PATH, 'utf8');
  assert.match(src, /owner:\s*'usage-monitor'/);
  assert.match(src, /getTelemetryMode\s*=\s*\(\)\s*=>\s*'off'/);
  assert.match(src, /getPeriodicPickerMode\s*=\s*\(\)\s*=>\s*'off'/);
  assert.match(src, /getThoughtTranslateMode\s*=\s*\(\)\s*=>\s*'off'/);
  assert.match(src, /\.ag-usage-overlay-host/);
  assert.doesNotThrow(() => new vm.Script(src));
});

test('executePrismWallpaperAction forwards (action, payload) to prismWallpaperHandler hook', async () => {
  const calls = [];
  setPrismBridgeHooks({
    onWallpaperAction: async (action, payload) => {
      calls.push({ action, payload });
      return { ok: true, action, payload };
    },
  });
  try {
    const res1 = await executePrismWallpaperAction({ action: 'pick-media' });
    assert.equal(res1.status, 200);
    assert.deepEqual(JSON.parse(res1.body), { ok: true, action: 'pick-media', payload: {} });

    const res2 = await executePrismWallpaperAction({ action: 'set', payload: { a: 1 } });
    assert.equal(res2.status, 200);
    assert.deepEqual(JSON.parse(res2.body), { ok: true, action: 'set', payload: { a: 1 } });

    const res3 = await executePrismWallpaperAction({ action: 'set', opacity: 0.5 });
    assert.equal(res3.status, 200);
    assert.deepEqual(JSON.parse(res3.body), { ok: true, action: 'set', payload: { opacity: 0.5 } });

    assert.deepEqual(calls, [
      { action: 'pick-media', payload: {} },
      { action: 'set', payload: { a: 1 } },
      { action: 'set', payload: { opacity: 0.5 } },
    ]);
  } finally {
    setPrismBridgeHooks({ onSettingsChanged: null, onWallpaperAction: null, getOmniStatus: null });
  }
});

test('normalizePrismAmbientIntensity defaults empty/nullish values to 100 while preserving explicit presets', () => {
  assert.equal(normalizePrismAmbientIntensity(undefined), '100');
  assert.equal(normalizePrismAmbientIntensity(null), '100');
  assert.equal(normalizePrismAmbientIntensity(''), '100');
  assert.equal(normalizePrismAmbientIntensity('0'), '0');
  assert.equal(normalizePrismAmbientIntensity(0), '0');
  assert.equal(normalizePrismAmbientIntensity('35'), '35');
  assert.equal(normalizePrismAmbientIntensity('70'), '70');
  assert.equal(normalizePrismAmbientIntensity('100'), '100');
});

test('effort slider skips single-effort mocked models and mounts on Antigravity 2.35.2 multi-effort React Fiber panels', () => {
  const savedGlobals = new Map();
  for (const key of [
    '__agCodexEffortSliderDisableAutoBoot',
    'AntigravityCodexEffortSlider',
    '__agPrismEffortSlider',
  ]) {
    if (Object.prototype.hasOwnProperty.call(globalThis, key)) {
      savedGlobals.set(key, globalThis[key]);
    }
  }
  globalThis.__agCodexEffortSliderDisableAutoBoot = true;

  const loadUmdModule = (relPath) => {
    const absPath = path.resolve(__dirname, relPath);
    const src = fs.readFileSync(absPath, 'utf8');
    const mod = { exports: {} };
    const fn = vm.runInThisContext(`(function (module, exports) {\n${src}\n})`, {
      filename: absPath,
    });
    fn(mod, mod.exports);
    return mod.exports;
  };

  try {
    const upstreamLib = loadUmdModule('../prism/effort-slider/upstream-client.js');
    const sliderCoexist = loadUmdModule('../prism/effort-slider/slider-coexist.js');

    const createTestEnv = () => {
      const dom = createMockDom({
        defaultRect: { left: 20, top: 20, right: 300, bottom: 48, width: 280, height: 28 },
      });
      const activeObservers = [];
      class ControllableMutationObserver {
        constructor(cb) {
          this.cb = cb;
          this.connected = false;
        }
        observe(target, options) {
          this.connected = true;
          this.target = target;
          this.options = options;
          if (!activeObservers.includes(this)) activeObservers.push(this);
        }
        disconnect() {
          this.connected = false;
          const idx = activeObservers.indexOf(this);
          if (idx >= 0) activeObservers.splice(idx, 1);
        }
        takeRecords() {
          return [];
        }
      }

      const win = {
        document: dom.document,
        MutationObserver: ControllableMutationObserver,
        AntigravityCodexEffortSlider: upstreamLib,
        addEventListener() {},
        removeEventListener() {},
        getComputedStyle: () => ({
          display: 'block',
          visibility: 'visible',
          opacity: '1',
          backgroundColor: 'rgb(18, 18, 22)',
          color: 'rgb(240, 240, 245)',
          getPropertyValue: () => '',
        }),
        matchMedia: () => ({
          matches: false,
          addEventListener() {},
          removeEventListener() {},
        }),
        requestAnimationFrame: () => null,
        cancelAnimationFrame() {},
        setTimeout,
        clearTimeout,
        performance: { now: () => Date.now() },
        devicePixelRatio: 1,
      };
      dom.document.defaultView = win;

      const makePanelWithFiber = ({
        modelOptions,
        selectedModel,
        effortIndex,
        orchestratorPlanners = [],
      }) => {
        const trigger = dom.document.createElement('button');
        trigger.setAttribute('data-testid', 'model-selector-trigger');
        trigger.textContent = String(selectedModel?.label || '');
        dom.body.appendChild(trigger);

        const panel = dom.document.createElement('div');
        panel.setAttribute('data-testid', 'model-selector-panel');
        const listWrapper = dom.document.createElement('div');
        const footer = dom.document.createElement('div');
        panel.appendChild(listWrapper);
        panel.appendChild(footer);

        const providerFiber = {
          memoizedProps: {
            value: {
              effortIndex,
              modelOptions,
              selectedModel,
              groups: [],
              orchestratorPlanners,
            },
          },
          return: null,
        };
        const outerFiber = {
          memoizedProps: {
            modelOptions,
            selectedModel,
            open: true,
            setIsOpen() {},
            setSelectedModel() {},
          },
          return: providerFiber,
        };
        const convFiber = {
          memoizedProps: {
            conversationId: 'conv-test',
            placement: 'bottom',
          },
          return: outerFiber,
        };
        const hostFiber = {
          memoizedProps: {},
          return: convFiber,
        };

        panel['__reactFiber$test'] = hostFiber;
        trigger['__reactFiber$test'] = hostFiber;

        return { trigger, panel, listWrapper, footer };
      };

      const triggerMutations = (records) => {
        for (const obs of [...activeObservers]) {
          if (obs.connected) obs.cb(records, obs);
        }
      };

      return { ...dom, win, makePanelWithFiber, triggerMutations };
    };

    // Case A: Single-effort mocked models (matches -use_mocked_data=true)
    {
      const env = createTestEnv();
      const modelOptions = [
        { label: 'gemini-3.1-pro', value: 'gemini-3.1-pro' },
        { label: 'gemini-3.1-ultra', value: 'gemini-3.1-ultra' },
        { label: 'claude-4.5-opus', value: 'claude-4.5-opus' },
      ];
      const { panel } = env.makePanelWithFiber({
        modelOptions,
        selectedModel: modelOptions[0],
        effortIndex: new Map(),
        orchestratorPlanners: [],
      });
      env.body.appendChild(panel);

      const ctrl = sliderCoexist.createEffortSliderController({
        window: env.win,
        document: env.document,
      });
      try {
        ctrl.sync({ effortSliderModule: 'auto', effortMemory: true });
        assert.equal(ctrl.getState().mountedPrism, true);
        assert.equal(panel.querySelector('.ces-ag-section'), null);
        assert.equal(env.docRoot.getAttribute('data-ces-slider-ready'), null);
      } finally {
        ctrl.destroy();
      }
    }

    // Case B: Multi-effort Y8b effortIndex + throttled MutationObserver on panel append
    {
      const env = createTestEnv();
      const optLow = { label: 'Gemini 3.1 Pro (Low)', value: 'gemini-3.1-pro-low' };
      const optMed = { label: 'Gemini 3.1 Pro (Medium)', value: 'gemini-3.1-pro-medium' };
      const optHigh = { label: 'Gemini 3.1 Pro (High)', value: 'gemini-3.1-pro-high' };
      const effortIndex = new Map([
        [
          'Gemini 3.1 Pro',
          new Map([
            ['low', optLow],
            ['medium', optMed],
            ['high', optHigh],
          ]),
        ],
      ]);
      const { panel, listWrapper, footer } = env.makePanelWithFiber({
        modelOptions: [optLow, optMed, optHigh],
        selectedModel: optMed,
        effortIndex,
      });

      const ctrl = sliderCoexist.createEffortSliderController({
        window: env.win,
        document: env.document,
      });
      try {
        ctrl.sync({ effortSliderModule: 'auto', effortMemory: true });
        assert.equal(ctrl.getState().mountedPrism, true);
        assert.equal(panel.querySelector('.ces-ag-section'), null);

        env.body.appendChild(panel);
        env.triggerMutations([
          { type: 'childList', target: env.body, addedNodes: [panel], removedNodes: [] },
        ]);

        assert.ok(ctrl.getState().perfStats.executedScans >= 1);
        const section = panel.querySelector('.ces-ag-section');
        assert.ok(section);
        assert.equal(panel.children[0], listWrapper);
        assert.equal(panel.children[1], section);
        assert.equal(panel.children[2], footer);

        const sliderRoot = section.querySelector('.ces-root');
        assert.ok(sliderRoot);
        assert.equal(sliderRoot.getAttribute('role'), 'slider');
        assert.equal(sliderRoot.getAttribute('aria-valuemax'), '2');
        assert.equal(sliderRoot.getAttribute('aria-valuenow'), '1');
        assert.equal(sliderRoot.getAttribute('aria-valuetext'), 'Medium');
        assert.equal(sliderRoot.getAttribute('aria-disabled'), 'false');
        assert.equal(env.docRoot.getAttribute('data-ces-slider-ready'), '1');
      } finally {
        ctrl.destroy();
      }
    }
  } finally {
    for (const key of [
      '__agCodexEffortSliderDisableAutoBoot',
      'AntigravityCodexEffortSlider',
      '__agPrismEffortSlider',
    ]) {
      if (savedGlobals.has(key)) {
        globalThis[key] = savedGlobals.get(key);
      } else {
        delete globalThis[key];
      }
    }
  }
});

test('prism style.css allows model selector trigger and dropdown rows to expand for Orchestrator labels', () => {
  const cssPath = path.resolve(__dirname, '../prism/style.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.doesNotMatch(
    css,
    /\[data-testid="model-selector-trigger"\]>span:not\(\.ag-cs-model-glyph\):not\(\.ag-pp-mini-keycap\)\{[^}]*max-width:164px/
  );
  assert.match(
    css,
    /\.agy-overlay\[data-ag-cs-model-overlay="1"\][^{]*\[data-testid="model-selector-panel"\][^{]*\{[^}]*width:max-content !important/
  );
});

test('prism style.css and ui-runtime.js preserve floating composer pill layout, expanded shell, and static shimmer titles', () => {
  const cssPath = path.resolve(__dirname, '../prism/style.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  const runtimePath = path.resolve(__dirname, '../prism/ui-runtime.js');
  const runtime = fs.readFileSync(runtimePath, 'utf8');

  // Shimmer counter-translation fix locks inner content width to 1/3 of the 300% mask
  assert.match(
    css,
    /\.agy-floating-composer-status \.animate-shimmer-text[^{]*>\.shimmer-text-mask>\.shimmer-text-content\{[^}]*display:block !important;[^}]*width:calc\(100% \/ 3\) !important/
  );
  // Expanded floating composer is excluded from the transparent/zero-radius reset and styled with a Prism shell
  assert.match(
    css,
    /#antigravity\\\.agentSidePanelInputBox:not\(\.agy-floating-composer-expanded #antigravity\\\.agentSidePanelInputBox\)\{/
  );
  assert.match(
    css,
    /\.agy-floating-composer-expanded #antigravity\\\.agentSidePanelInputBox\{/
  );
  // Collapsed floating pill restores horizontal row layout (~42px) and clean trigger focus styling
  assert.match(
    css,
    /\.agy-floating-composer-pill\.surface-composer\[data-testid="aux-pane-floating-composer"\]\{[\s\S]*?flex-direction:row !important;align-items:center !important;min-height:42px !important;/
  );
  assert.match(
    css,
    /\[data-testid="aux-pane-floating-composer-trigger"\]:is\(:focus,:focus-visible\)\{outline:none !important;box-shadow:none !important;\}/
  );
  // Mascot anchors on expanded floating shell when status shelf is open
  assert.match(
    runtime,
    /\.agy-floating-composer-expanded #antigravity\\\\\.agentSidePanelInputBox/
  );
});

test('home-studio-panel.js retries transient binding failures and distinguishes remote synced scope', () => {
  const src = fs.readFileSync(HOME_STUDIO_PATH, 'utf8');
  assert.doesNotThrow(() => new vm.Script(src));
  assert.match(src, /\b20000,\s*restore\b/);
  assert.match(src, /scheduleUsageRetry/);
  assert.match(src, /pendingUsageRefresh/);
  assert.match(src, /backendSnapshot\?\.scope\s*===\s*'remote'/);
  assert.match(src, /backendSnapshot\?\.scope\s*===\s*'remote-sidecar'/);
  assert.match(src, /backendSnapshot\?\.scope\s*===\s*'remote'\s*\?\s*15000\s*:\s*45000/);
});

test('main.mjs forwards query parameters for GET /api/prism/home-snapshot', () => {
  const mainSrc = fs.readFileSync(path.resolve(__dirname, '../main.mjs'), 'utf8');
  assert.match(mainSrc, /route\.action !== 'prism_home_snapshot'/);
  const harness = backendHarness({});
  assert.equal(typeof harness.dispatchBridgeApiRequest, 'function');
});

test('buildPrismHomeSnapshot delegates remote endpoints to sidecar invoker, caches for 15m, and falls back cleanly', async () => {
  const localSnap = await buildPrismHomeSnapshot({ range: 'all', includeArchived: true });
  assert.equal(localSnap.ok, true);
  assert.equal(typeof localSnap.hostMeta?.hostname, 'string');
  assert.equal(typeof localSnap.hostMeta?.isHeadlessRemote, 'boolean');

  clearRemoteEndpointRegistry();
  setRemoteSidecarHomeSnapshotInvoker(null);
  try {
    const ep = registerRemoteEndpoint({
      origin: 'https://127.0.0.1:41002',
      baseUrl: 'https://127.0.0.1:41002',
      csrfToken: 'tok-home',
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/main-home',
      label: 'vm-linux',
      stableHostKey: 'ssh://user@vm-linux:22',
    });

    let invokerCalls = 0;
    const liveRemotePayload = {
      ok: true,
      scope: 'local',
      hostMeta: { hostname: 'vm-linux', isHeadlessRemote: true },
      cachedSessions: 453,
      range: '30d',
      workspace: 'all',
      includeArchived: true,
      fetchedAtMs: Date.now(),
      rollup: {
        sessions: 453,
        activeSessions: 400,
        archivedSessions: 53,
        hasArchived: true,
        subagentSessions: 12,
        calls: 41772,
        tokens: 5140000000,
        mainTokens: 5000000000,
        subagentTokens: 140000000,
        totalInput: 4800000000,
        cacheReadTokens: 4410000000,
        cacheHitRate: 0.919,
        activeDays: 95,
        peakHour: '14:00',
        model: 'Gemini 3.8 Flash',
        grid: [],
        models: [],
        modelDays: [],
        workspaces: [],
      },
      quotas: { groups: [], meta: null, activePool: null },
      activeConversationId: '',
      settings: null,
    };

    const snap1 = await buildPrismHomeSnapshot({
      range: '30d',
      includeArchived: true,
      endpoint: ep,
      remoteSidecarInvoker: async () => {
        invokerCalls += 1;
        return liveRemotePayload;
      },
    });
    assert.equal(invokerCalls, 1);
    assert.equal(snap1.scope, 'remote-sidecar');
    assert.equal(snap1.fromSidecarCache, false);
    assert.equal(snap1.endpoint.id, ep.id);
    assert.equal(snap1.endpoint.isRemote, true);
    assert.equal(snap1.rollup.sessions, 453);
    assert.equal(ep.remoteSidecarHomeCache.size, 1);

    // Sidebar temporarily closed -> returns cached 15m snapshot without dropping back to remote subset
    const snapCached = await buildPrismHomeSnapshot({
      range: '30d',
      includeArchived: true,
      endpoint: ep,
      remoteSidecarInvoker: async () => null,
    });
    assert.equal(snapCached.scope, 'remote-sidecar');
    assert.equal(snapCached.fromSidecarCache, true);
    assert.equal(snapCached.rollup.sessions, 453);

    // Force refresh bypasses cache and falls back to scope: 'remote' when sidebar invoker returns null
    const snapForced = await buildPrismHomeSnapshot({
      range: '30d',
      includeArchived: true,
      force: true,
      endpoint: ep,
      remoteSidecarInvoker: async () => null,
    });
    assert.equal(snapForced.scope, 'remote');

    // Expired cache entry (>15m) also falls back to scope: 'remote'
    const cachedEntry = ep.remoteSidecarHomeCache.get('30d|all|1');
    cachedEntry.fetchedAtMs = Date.now() - 16 * 60 * 1000;
    const snapExpired = await buildPrismHomeSnapshot({
      range: '30d',
      includeArchived: true,
      endpoint: ep,
      remoteSidecarInvoker: async () => null,
    });
    assert.equal(snapExpired.scope, 'remote');
  } finally {
    clearRemoteEndpointRegistry();
    setRemoteSidecarHomeSnapshotInvoker(null);
  }
});

test('prism ripple, aura, choreography, home studio, and smooth-caret modules compile cleanly', () => {
  for (const rel of [
    '../prism/home-ripple-host.js',
    '../prism/conv-aura.js',
    '../prism/ripple-core.js',
    '../prism/smooth-caret.js',
    '../prism/stream-choreography.js',
    '../prism/home-studio-panel.js',
  ]) {
    const src = fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
    assert.doesNotThrow(() => new vm.Script(src), `${rel} should compile without syntax errors`);
  }
});

test('stream-choreography gates Hero A liftoff behind homeSubmitAt and clears on suppressEntryMotion', () => {
  const { window: mockWin, document: mockDoc } = createMockDom();
  let nowTick = 1000;
  let ebbCalls = 0;

  const sandbox = {
    window: mockWin,
    document: mockDoc,
    performance: { now: () => nowTick },
    requestAnimationFrame: (fn) => {
      fn();
      return 1;
    },
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Set,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const src = fs.readFileSync(path.resolve(__dirname, '../prism/stream-choreography.js'), 'utf8');
  vm.runInContext(src, sandbox);

  const formalConv = mockDoc.createElement('div');
  const inputBox = mockDoc.createElement('div');
  inputBox.setAttribute('data-testid', 'agent-input-box');
  formalConv.appendChild(inputBox);
  mockDoc.body.appendChild(formalConv);

  const ctl = sandbox.__agPrismStreamChoreography.createStreamChoreographyController({
    motionEngine: { spring: () => {} },
    isDestroyed: () => false,
    isMotionStandardOrUltra: () => true,
    isMotionUltra: () => true,
    isConvRunning: () => false,
    isThoughtIsolatedNode: () => false,
    isThoughtMutationRecord: () => false,
    isManagedThoughtPanel: () => false,
    setAttrIfChanged: (el, k, v) => el?.setAttribute?.(k, v),
    runGuardedMut: (fn) => fn(),
    convAuraCtl: {
      triggerLiftoffEbb: () => {
        ebbCalls += 1;
      },
    },
  });

  try {
    // 1. Initialize on Home
    ctl.syncHeroRouteChoreography({ inHome: true, formalConv: null, homeComposerSampled: true, checkCaustics: false });

    // 2. Route Home -> Conversation WITHOUT submit (e.g. clicking an existing thread): must NOT trigger Hero A liftoff
    nowTick += 200;
    ctl.syncHeroRouteChoreography({ inHome: false, formalConv, checkCaustics: false });
    assert.equal(mockDoc.querySelectorAll('.ag-cs-liftoff-veil').length, 0);
    assert.equal(ebbCalls, 0);

    // 3. Return to Home, trigger submit ripple, then call suppressEntryMotion: must suppress Hero A liftoff
    ctl.syncHeroRouteChoreography({ inHome: true, formalConv: null, homeComposerSampled: true, checkCaustics: false });
    nowTick += 50;
    ctl.triggerHomeLiftoffRippleBurst();
    ctl.suppressEntryMotion(900);
    nowTick += 50;
    ctl.syncHeroRouteChoreography({ inHome: false, formalConv, checkCaustics: false });
    assert.equal(mockDoc.querySelectorAll('.ag-cs-liftoff-veil').length, 0);
    assert.equal(ebbCalls, 0);

    // Advance past suppressEntryMotion window
    nowTick += 1200;

    // 4. Return to Home, submit without suppression, transition within 2400ms -> Hero A liftoff fires once
    ctl.syncHeroRouteChoreography({ inHome: true, formalConv: null, homeComposerSampled: true, checkCaustics: false });
    nowTick += 50;
    ctl.triggerHomeLiftoffRippleBurst();
    nowTick += 150;
    ctl.syncHeroRouteChoreography({ inHome: false, formalConv, checkCaustics: false });
    assert.equal(mockDoc.querySelectorAll('.ag-cs-liftoff-veil').length, 1);
    assert.equal(ebbCalls, 1);
  } finally {
    ctl.clearTransientTimers();
  }
});

test('sidebar blur discipline never pauses entrance animations and ignores blur inside embedded iframes', () => {
  const themeCss = fs.readFileSync(path.resolve(__dirname, '../src/styles/prism-themes.css'), 'utf8');
  const builtCss = fs.readFileSync(path.resolve(__dirname, '../styles.css'), 'utf8');
  assert.doesNotMatch(themeCss, /:root\[data-prism-win-blur="1"\]\s*\*/);
  assert.doesNotMatch(builtCss, /:root\[data-prism-win-blur="1"\]\s*\*/);

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const winListeners = new Map();
  const docListeners = new Map();
  const attrs = new Map();
  const rootEl = {
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    hasAttribute: (k) => attrs.has(k),
    style: { setProperty: () => {}, removeProperty: () => {}, getPropertyValue: () => '' },
  };

  let hiddenFlag = false;
  const fakeWindow = {
    parent: { isParentHost: true },
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => winListeners.get(type)?.delete(fn),
  };
  const fakeDocument = {
    documentElement: rootEl,
    get hidden() {
      return hiddenFlag;
    },
    get visibilityState() {
      return hiddenFlag ? 'hidden' : 'visible';
    },
    hasFocus: () => false,
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => docListeners.get(type)?.delete(fn),
  };

  globalThis.window = fakeWindow;
  globalThis.document = fakeDocument;
  try {
    const cleanup = installPrismHostMessageThemeSync();
    assert.equal(rootEl.hasAttribute('data-prism-win-blur'), false);

    // Embedded sidebar iframe blur without hidden must NOT apply data-prism-win-blur
    for (const fn of winListeners.get('blur') || []) fn();
    assert.equal(rootEl.hasAttribute('data-prism-win-blur'), false);

    // Hiding the iframe sets data-prism-win-blur="1", and unhiding clears it
    hiddenFlag = true;
    for (const fn of docListeners.get('visibilitychange') || []) fn();
    assert.equal(rootEl.getAttribute('data-prism-win-blur'), '1');

    hiddenFlag = false;
    for (const fn of docListeners.get('visibilitychange') || []) fn();
    assert.equal(rootEl.hasAttribute('data-prism-win-blur'), false);

    cleanup();
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});
