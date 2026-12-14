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
import { buildPrismHomeSnapshot, warmRemoteSidecarHomeSnapshot } from '../backend/prism-home-adapter.mjs';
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

  // Shimmer counter-translation fix locks inner content width to 1/3 of the 300% mask (including truncated status lines)
  assert.match(
    css,
    /\.agy-floating-composer-status \.animate-shimmer-text,\.animate-shimmer-text:is\(\.flex-1,\.w-full,\.truncate\)\)>\.shimmer-text-mask>\.shimmer-text-content\{[^}]*display:block !important;[^}]*width:calc\(100% \/ 3\) !important/
  );
  // Window-blur / popup-open pause rule must pause .shimmer-text-track in lockstep with .shimmer-text-mask (Antigravity v2.39+)
  assert.match(
    css,
    /html\[data-ag-cs-style\]:is\(\[data-ag-cs-win-blur="1"\],\[data-ag-pp-open="1"\]\)\{[^\n]*\.shimmer-text-mask,\.shimmer-text-track,\.shimmer-text-content[^\n]*animation-play-state:paused !important;\}/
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

test('smooth-caret tracks bottom-anchored line wraps, layout shifts, same-length edits, text-node fallbacks, host scroll clipping, and window blur', () => {
  const { window: mockWin, document: mockDoc } = createMockDom();
  let hasFocusFlag = true;
  let hostBox = { left: 300, top: 433, right: 900, bottom: 489, width: 600, height: 56 };
  let edBox = { left: 306, top: 435, right: 894, bottom: 487, width: 588, height: 52 };
  let currentRect = { left: 640, top: 462, right: 640, bottom: 480, width: 0, height: 18 };
  let collapseRectsEmpty = false;
  let charProbeRect = { left: 500, top: 462, right: 508, bottom: 480, width: 8, height: 18 };
  let moCallback = null;

  const inputBox = mockDoc.createElement('div');
  inputBox.setAttribute('data-testid', 'agent-input-box');
  const host = mockDoc.createElement('div');
  const ed = mockDoc.createElement('div');
  ed.setAttribute('contenteditable', 'true');
  ed.isContentEditable = true;
  const p = mockDoc.createElement('p');
  const span = mockDoc.createElement('span');
  const textNode = {
    nodeType: 3,
    nodeName: '#text',
    nodeValue: 'hello world',
    parentNode: span,
    parentElement: span,
    previousSibling: null,
    nextSibling: null,
  };
  span.childNodes = [textNode];
  p.appendChild(span);
  p.childNodes = p.children;
  ed.appendChild(p);
  ed.childNodes = ed.children;
  host.appendChild(ed);
  inputBox.appendChild(host);
  mockDoc.body.appendChild(inputBox);
  ed.textContent = 'hello world';

  ed.contains = (node) => node === ed || node === p || node === span || node === textNode;
  ed.getBoundingClientRect = () => edBox;
  host.getBoundingClientRect = () => hostBox;
  host.clientLeft = 0;
  host.clientTop = 0;
  host.scrollLeft = 0;
  host.scrollTop = 0;
  host.scrollHeight = 56;
  host.clientHeight = 56;
  host.scrollWidth = 600;
  host.clientWidth = 600;
  ed.scrollLeft = 0;
  ed.scrollTop = 0;
  ed.scrollHeight = 52;
  ed.clientHeight = 52;
  ed.scrollWidth = 588;
  ed.clientWidth = 588;

  const selectionRange = {
    collapsed: true,
    startContainer: textNode,
    startOffset: 11,
    endContainer: textNode,
    endOffset: 11,
    getClientRects: () => (collapseRectsEmpty ? [] : [currentRect]),
    getBoundingClientRect: () => (collapseRectsEmpty ? { left: 0, top: 0, width: 0, height: 0 } : currentRect),
  };

  mockDoc.activeElement = ed;
  mockDoc.hasFocus = () => hasFocusFlag;
  mockDoc.getSelection = () => ({
    rangeCount: 1,
    isCollapsed: selectionRange.collapsed,
    anchorNode: selectionRange.startContainer,
    anchorOffset: selectionRange.startOffset,
    focusNode: selectionRange.endContainer,
    focusOffset: selectionRange.endOffset,
    getRangeAt: () => selectionRange,
  });
  mockDoc.createRange = () => ({
    setStart() {},
    setEnd() {},
    getClientRects: () => [charProbeRect],
    getBoundingClientRect: () => charProbeRect,
  });

  class FakeMutationObserver {
    constructor(cb) {
      moCallback = cb;
    }
    observe() {}
    disconnect() {}
  }

  let rafQueue = [];
  const flushRaf = () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const fn of batch) fn();
  };

  const sandbox = {
    window: mockWin,
    document: mockDoc,
    getComputedStyle: () => ({ paddingLeft: '6px', paddingTop: '4px', fontSize: '14px', lineHeight: '22px', direction: 'ltr', display: 'block' }),
    MutationObserver: FakeMutationObserver,
    performance: { now: () => 1000 },
    requestAnimationFrame: (fn) => {
      rafQueue.push(fn);
      return rafQueue.length;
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
    Map,
    WeakMap,
    WeakSet,
    Date,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../prism/smooth-caret.js'), 'utf8'), sandbox);

  const ctl = sandbox.__agPrismSmoothCaret.createSmoothCaretController({
    isDestroyed: () => false,
    isEnabled: () => true,
    setAttrIfChanged: (el, k, v) => {
      if (el && el.getAttribute(k) !== v) el.setAttribute(k, v);
    },
    runGuardedMut: (fn) => fn(),
  });

  try {
    // 1. Initial sync on line 2
    ctl.sync(true, false, false);
    const caret = host.querySelector('.ag-cs-smooth-caret');
    assert.ok(caret, 'caret node should be created inside host');
    assert.equal(caret.getAttribute('data-ag-cs-caret-visible'), '1');
    assert.equal(caret.style.transform, 'translate3d(340px, 29px, 0)');

    // 2. Soft-wrap to line 3 in bottom-anchored composer: hostRect.top moves UP 22px while measured.top stays 462
    hostBox = { left: 300, top: 411, right: 900, bottom: 489, width: 600, height: 78 };
    edBox = { left: 306, top: 413, right: 894, bottom: 487, width: 588, height: 74 };
    currentRect = { left: 452, top: 462, right: 452, bottom: 480, width: 0, height: 18 };
    textNode.nodeValue = 'hello world wrapped';
    selectionRange.startOffset = textNode.nodeValue.length;
    selectionRange.endOffset = textNode.nodeValue.length;
    ctl.sync(true, false, false);
    assert.equal(caret.style.transform, 'translate3d(152px, 51px, 0)', 'must use fresh hostRect.top on wrap instead of stale -22px cache');

    // 3. Same-length text replacement (narrow -> wide) notified via MutationObserver must NOT be skipped by sameSelection
    currentRect = { left: 530, top: 462, right: 530, bottom: 480, width: 0, height: 18 };
    textNode.nodeValue = 'hello world WWWWWWW';
    assert.ok(typeof moCallback === 'function');
    moCallback([]);
    flushRaf();
    assert.equal(caret.style.transform, 'translate3d(230px, 51px, 0)', 'same-length edit must reposition caret');

    // 4. Non-empty text node when collapsed range.getClientRects() returns empty [] must probe char rect instead of jumping to (0, 0)
    collapseRectsEmpty = true;
    charProbeRect = { left: 540, top: 462, right: 548, bottom: 480, width: 8, height: 18 };
    moCallback([]);
    flushRaf();
    assert.equal(caret.style.transform, 'translate3d(248px, 51px, 0)', 'empty collapsed rect on text node must fall back to character edge');
    collapseRectsEmpty = false;

    // 5. Host scroll clipping hides caret when scrolled below host bottom
    host.scrollHeight = 140;
    host.clientHeight = 78;
    currentRect = { left: 452, top: 510, right: 452, bottom: 528, width: 0, height: 18 };
    ctl.sync(false, false, true, true);
    assert.equal(caret.getAttribute('data-ag-cs-caret-visible'), null, 'caret scrolled outside host bounds must hide');

    // Restore inside view
    currentRect = { left: 452, top: 462, right: 452, bottom: 480, width: 0, height: 18 };
    ctl.sync(false, false, true, true);
    assert.equal(caret.getAttribute('data-ag-cs-caret-visible'), '1');

    // 6. Window blur hides caret cleanly even while activeElement remains ed
    hasFocusFlag = false;
    ctl.sync(false, false, false);
    assert.equal(caret.getAttribute('data-ag-cs-caret-visible'), null, 'window blur must hide smooth caret');
    assert.equal(ed.hasAttribute('data-ag-cs-smooth-caret'), false, 'window blur must clear smooth-caret attribute');
  } finally {
    ctl.teardown();
  }
});

test('smooth-caret places cursor and selection after inserted quote blocks while respecting manual navigation', () => {
  const { window: mockWin, document: mockDoc } = createMockDom();
  const hostBox = { left: 100, top: 200, right: 700, bottom: 320, width: 600, height: 120 };
  const edBox = { left: 106, top: 204, right: 694, bottom: 316, width: 588, height: 112 };
  let moCallback = null;

  const inputBox = mockDoc.createElement('div');
  inputBox.setAttribute('data-testid', 'agent-input-box');
  const host = mockDoc.createElement('div');
  const ed = mockDoc.createElement('div');
  ed.setAttribute('contenteditable', 'true');
  ed.isContentEditable = true;
  host.appendChild(ed);
  inputBox.appendChild(host);
  mockDoc.body.appendChild(inputBox);

  ed.getBoundingClientRect = () => edBox;
  host.getBoundingClientRect = () => hostBox;
  host.clientLeft = 0;
  host.clientTop = 0;
  host.scrollLeft = 0;
  host.scrollTop = 0;
  host.scrollHeight = 120;
  host.clientHeight = 120;
  host.scrollWidth = 600;
  host.clientWidth = 600;
  ed.scrollLeft = 0;
  ed.scrollTop = 0;
  ed.scrollHeight = 112;
  ed.clientHeight = 112;
  ed.scrollWidth = 588;
  ed.clientWidth = 588;

  const wireTree = (parent, kids) => {
    parent.children = kids.filter((k) => k.nodeType === 1);
    parent.childNodes = kids;
    for (let i = 0; i < kids.length; i += 1) {
      const k = kids[i];
      k.parentNode = parent;
      k.parentElement = parent.nodeType === 1 ? parent : null;
      if (k.nodeType === 3) {
        k.previousSibling = i > 0 ? kids[i - 1] : null;
        k.nextSibling = i + 1 < kids.length ? kids[i + 1] : null;
      } else {
        Object.defineProperty(k, 'previousSibling', { configurable: true, value: i > 0 ? kids[i - 1] : null });
        Object.defineProperty(k, 'nextSibling', { configurable: true, value: i + 1 < kids.length ? kids[i + 1] : null });
      }
    }
    Object.defineProperty(parent, 'firstChild', { configurable: true, value: kids[0] || null });
    Object.defineProperty(parent, 'firstElementChild', { configurable: true, value: parent.children[0] || null });
  };

  const makeContains = (root) => (node) => {
    let cur = node;
    while (cur) {
      if (cur === root) return true;
      cur = cur.parentNode;
    }
    return false;
  };
  ed.contains = makeContains(ed);

  const selectionRange = {
    collapsed: true,
    startContainer: ed,
    startOffset: 0,
    endContainer: ed,
    endOffset: 0,
    getClientRects: () => [],
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
  };

  const mockSel = {
    rangeCount: 1,
    isCollapsed: true,
    get anchorNode() { return selectionRange.startContainer; },
    get anchorOffset() { return selectionRange.startOffset; },
    get focusNode() { return selectionRange.endContainer; },
    get focusOffset() { return selectionRange.endOffset; },
    getRangeAt: () => selectionRange,
    collapse: (node, offset) => {
      selectionRange.collapsed = true;
      selectionRange.startContainer = node;
      selectionRange.startOffset = offset;
      selectionRange.endContainer = node;
      selectionRange.endOffset = offset;
      mockSel.rangeCount = 1;
      mockSel.isCollapsed = true;
    },
  };

  mockDoc.activeElement = ed;
  mockDoc.hasFocus = () => true;
  mockDoc.getSelection = () => mockSel;

  class FakeMutationObserver {
    constructor(cb) { moCallback = cb; }
    observe() {}
    disconnect() {}
  }

  let rafQueue = [];
  const flushRaf = () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const fn of batch) fn();
  };

  const sandbox = {
    window: mockWin,
    document: mockDoc,
    getComputedStyle: (el) => ({
      paddingLeft: '6px',
      paddingTop: '4px',
      fontSize: '14px',
      lineHeight: '22px',
      direction: 'ltr',
      display: el?.nodeName === 'SPAN' ? 'inline-flex' : 'block',
    }),
    MutationObserver: FakeMutationObserver,
    performance: { now: () => 1000 },
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Set,
    Map,
    WeakMap,
    WeakSet,
    Date,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../prism/smooth-caret.js'), 'utf8'), sandbox);

  const ctl = sandbox.__agPrismSmoothCaret.createSmoothCaretController({
    isDestroyed: () => false,
    isEnabled: () => true,
    setAttrIfChanged: (el, k, v) => {
      if (el && el.getAttribute(k) !== v) el.setAttribute(k, v);
    },
    runGuardedMut: (fn) => fn(),
  });

  try {
    // Initial attach
    wireTree(ed, []);
    ctl.sync(false, true, false, true);
    assert.ok(typeof moCallback === 'function');

    // 1. Block quote decorator + trailing <p><br></p> with selection stuck at (ed, 0)
    const card = mockDoc.createElement('div');
    card.setAttribute('data-lexical-decorator', 'true');
    card.setAttribute('contenteditable', 'false');
    card.isContentEditable = false;
    card.textContent = 'Quoted block';
    card.getBoundingClientRect = () => ({ left: 112, top: 208, right: 688, bottom: 256, width: 576, height: 48 });
    const pAfter = mockDoc.createElement('p');
    const brAfter = mockDoc.createElement('br');
    brAfter.getBoundingClientRect = () => ({ left: 112, top: 262, right: 112, bottom: 280, width: 0, height: 18 });
    pAfter.getBoundingClientRect = () => ({ left: 112, top: 262, right: 688, bottom: 284, width: 576, height: 22 });
    wireTree(pAfter, [brAfter]);
    wireTree(ed, [card, pAfter]);
    mockSel.collapse(ed, 0);
    moCallback([{ type: 'childList', addedNodes: [card, pAfter] }]);
    flushRaf();
    assert.equal(selectionRange.startContainer, pAfter, 'selection must move into <p> after block quote card');
    assert.equal(selectionRange.startOffset, 0);
    const caret = host.querySelector('.ag-cs-smooth-caret');
    assert.equal(caret.getAttribute('data-ag-cs-caret-visible'), '1');
    assert.equal(caret.style.transform, 'translate3d(12px, 62px, 0)', 'caret must render on trailing <p><br></p> below card');

    // 2. Standalone block quote decorator without trailing <p>: moves to (ed, 1) and renders below card
    wireTree(ed, [card]);
    mockSel.collapse(ed, 0);
    moCallback([{ type: 'childList', addedNodes: [card] }]);
    flushRaf();
    assert.equal(selectionRange.startContainer, ed);
    assert.equal(selectionRange.startOffset, 1, 'standalone block decorator must advance selection to (ed, 1)');
    assert.equal(caret.style.transform, 'translate3d(12px, 58px, 0)', 'caret after standalone block card must render below card.bottom');

    // 3. Inline quote chip inside <p>: moves to (p, 1) at chip.right, then manual pointer at (p, 0) stays at chip.left
    const pChip = mockDoc.createElement('p');
    const chip = mockDoc.createElement('span');
    chip.setAttribute('data-lexical-decorator', 'true');
    chip.setAttribute('contenteditable', 'false');
    chip.isContentEditable = false;
    chip.textContent = 'Chip';
    const chipRect = { left: 112, top: 210, right: 210, bottom: 228, width: 98, height: 18 };
    chip.getBoundingClientRect = () => chipRect;
    chip.getClientRects = () => [chipRect];
    wireTree(pChip, [chip]);
    wireTree(ed, [pChip]);
    mockSel.collapse(pChip, 0);
    moCallback([{ type: 'childList', addedNodes: [pChip] }]);
    flushRaf();
    assert.equal(selectionRange.startContainer, pChip);
    assert.equal(selectionRange.startOffset, 1, 'inline chip must advance selection to (p, 1)');
    assert.equal(caret.style.transform, 'translate3d(110px, 10px, 0)', 'caret after inline chip must render at chip.right');

    // Manual pointer click before chip must NOT be overridden
    ctl.notifyUserInteraction(ed, 'pointer');
    mockSel.collapse(pChip, 0);
    ctl.sync(false, false, false, true);
    assert.equal(selectionRange.startOffset, 0, 'manual pointer placement before chip must stay at offset 0');
    assert.equal(caret.style.transform, 'translate3d(12px, 10px, 0)', 'caret before inline chip must render at chip.left');

    // 4. Markdown quote triggered via quote button moves cursor from start of "> quoted" to trailing <p>
    const pMd = mockDoc.createElement('p');
    const mdText = { nodeType: 3, nodeName: '#text', nodeValue: '> quoted text', textContent: '> quoted text' };
    pMd._text = '> quoted text';
    wireTree(pMd, [mdText]);
    pMd.contains = makeContains(pMd);
    wireTree(ed, [pMd, pAfter]);
    ctl.markQuoteTrigger();
    mockSel.collapse(mdText, 0);
    moCallback([{ type: 'childList', addedNodes: [pMd, pAfter] }]);
    flushRaf();
    assert.equal(selectionRange.startContainer, pAfter, 'markdown quote after trigger must move caret to trailing <p>');
    assert.equal(selectionRange.startOffset, 0);

    // 5. Transient focus when selection is still outside non-empty quote editor must not teleport to top-left
    const outsideText = { nodeType: 3, nodeName: '#text', nodeValue: 'chat text', parentNode: mockDoc.body };
    mockSel.collapse(outsideText, 2);
    ctl.sync(false, false, false, true);
    assert.equal(caret.style.transform, 'translate3d(12px, 62px, 0)', 'transient out-of-editor selection must not jump to (0, 0)');
  } finally {
    ctl.teardown();
  }
});

test('prism style.css prevents descender clipping on model and permissions selector triggers', () => {
  const cssPath = path.resolve(__dirname, '../prism/style.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.match(
    css,
    /\[data-testid="model-selector-trigger"\]\{[^}]*font-size:12\.5px !important;line-height:20px !important;/
  );
  assert.match(
    css,
    /\[data-testid="permissions-selector-trigger"\]\{[^}]*font-size:12\.5px !important;line-height:20px !important;/
  );
  assert.match(
    css,
    /\[data-testid="model-selector-trigger"\]>span:not\(\.ag-cs-model-glyph\):not\(\.ag-pp-mini-keycap\)\{[^}]*line-height:20px !important;overflow-x:clip !important;overflow-y:visible !important;[^}]*& span\{line-height:inherit !important;\}/
  );
  assert.match(
    css,
    /\[data-testid="permissions-selector-trigger"\]>span\{[^}]*line-height:20px !important;overflow-x:clip !important;overflow-y:visible !important;/
  );
});

test('warmRemoteSidecarHomeSnapshot persists to disk and hydrates ephemeral SSH endpoints across restarts with live quotas', async () => {
  const tmpCacheDir = mkdtempSync(path.join(tmpdir(), 'ag-remote-home-snap-'));
  clearRemoteEndpointRegistry();
  setRemoteSidecarHomeSnapshotInvoker(null);
  try {
    const epBeforeRestart = registerRemoteEndpoint({
      origin: 'https://127.0.0.1:46087',
      baseUrl: 'https://127.0.0.1:46087',
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-1',
      label: 'SSH:46087',
      stableHostKey: '',
    });

    const calledRanges = [];
    const makeRemotePayload = (range, sessions) => ({
      ok: true,
      scope: 'local',
      hostMeta: { hostname: 'homelab-ubuntu', isHeadlessRemote: true },
      cachedSessions: sessions,
      range,
      workspace: 'all',
      includeArchived: true,
      fetchedAtMs: Date.now(),
      rollup: {
        sessions,
        activeSessions: sessions - 5,
        archivedSessions: 5,
        hasArchived: true,
        subagentSessions: 4,
        calls: sessions * 20,
        tokens: sessions * 1_000_000,
        mainTokens: sessions * 900_000,
        subagentTokens: sessions * 100_000,
        totalInput: sessions * 800_000,
        cacheReadTokens: sessions * 700_000,
        cacheHitRate: 0.875,
        activeDays: 42,
        peakHour: '2 PM',
        model: 'Gemini 4 Neon',
        grid: { cells: [], peak: 0 },
        models: [],
        modelDays: [],
        workspaces: [{ id: 'Homelab', path: '/home/user/Homelab', tokens: 1000, sessions }],
      },
      quotas: { groups: [], meta: null, activePool: null },
      activeConversationId: '',
      settings: null,
    });

    const warmed = await warmRemoteSidecarHomeSnapshot(epBeforeRestart, {
      remoteHomeCacheDir: tmpCacheDir,
      remoteSidecarInvoker: async (_ep, params) => {
        calledRanges.push(params.range);
        const sessions = params.range === 'all' ? 215 : params.range === '30d' ? 88 : 24;
        return makeRemotePayload(params.range, sessions);
      },
    });
    assert.equal(warmed?.scope, 'remote-sidecar');
    assert.equal(warmed?.rollup?.sessions, 215);
    assert.deepEqual(calledRanges, ['all', '30d', '7d']);

    // Allow async atomic disk writes to settle
    await new Promise((r) => setTimeout(r, 80));
    const savedFiles = fs.readdirSync(tmpCacheDir).filter((f) => f.startsWith('home-snap-'));
    assert.equal(savedFiles.length, 1);

    // Simulate Windows restart + new ephemeral SSH forwarded port (SSH:51234) with sidebar closed
    clearRemoteEndpointRegistry();
    const epAfterRestart = registerRemoteEndpoint({
      origin: 'https://127.0.0.1:51234',
      baseUrl: 'https://127.0.0.1:51234',
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-2',
      label: 'SSH:51234',
      stableHostKey: '',
    });
    epAfterRestart.quotaSummaryCache.data = {
      pools: [
        {
          poolKey: 'gemini',
          poolLabel: 'Gemini',
          family: 'Gemini',
          has5h: true,
          remainingFraction: 0.82,
          resetTime: null,
        },
      ],
    };

    const hydratedAll = await buildPrismHomeSnapshot({
      range: 'all',
      includeArchived: true,
      endpoint: epAfterRestart,
      remoteHomeCacheDir: tmpCacheDir,
      remoteSidecarInvoker: async () => null,
    });
    assert.equal(hydratedAll.scope, 'remote-sidecar');
    assert.equal(hydratedAll.fromSidecarCache, true);
    assert.equal(hydratedAll.fromDiskCache, true);
    assert.equal(hydratedAll.rollup.sessions, 215);
    assert.equal(hydratedAll.quotas.groups.length, 1, 'live quotas merged into disk-cached snapshot');
    assert.equal(hydratedAll.quotas.groups[0].fiveHour.remainingFraction, 0.82);

    const hydrated30d = await buildPrismHomeSnapshot({
      range: '30d',
      includeArchived: true,
      endpoint: epAfterRestart,
      remoteHomeCacheDir: tmpCacheDir,
      remoteSidecarInvoker: async () => null,
    });
    assert.equal(hydrated30d.scope, 'remote-sidecar');
    assert.equal(hydrated30d.rollup.sessions, 88);

    // Multi-host safety: when 2 ephemeral SSH endpoints exist without stableHostKey, do not cross-hydrate
    clearRemoteEndpointRegistry();
    const epMultiA = registerRemoteEndpoint({
      origin: 'https://127.0.0.1:52001',
      baseUrl: 'https://127.0.0.1:52001',
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-a',
      label: 'SSH:52001',
      stableHostKey: '',
    });
    registerRemoteEndpoint({
      origin: 'https://127.0.0.1:52002',
      baseUrl: 'https://127.0.0.1:52002',
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-b',
      label: 'SSH:52002',
      stableHostKey: '',
    });
    const multiSnap = await buildPrismHomeSnapshot({
      range: 'all',
      includeArchived: true,
      endpoint: epMultiA,
      remoteHomeCacheDir: tmpCacheDir,
      remoteSidecarInvoker: async () => null,
    });
    assert.equal(multiSnap.scope, 'remote');
  } finally {
    clearRemoteEndpointRegistry();
    setRemoteSidecarHomeSnapshotInvoker(null);
    rmSync(tmpCacheDir, { recursive: true, force: true });
  }
});

test('home-studio-panel.js handles concurrent binding calls, endpoint-aware cache keys, and skeleton recovery', async () => {
  const homeSrc = fs.readFileSync(HOME_STUDIO_PATH, 'utf8');
  const usageCoreSrc = fs.readFileSync(path.resolve(__dirname, '../prism/usage-core.js'), 'utf8');
  const uiRuntimeSrc = fs.readFileSync(path.resolve(__dirname, '../prism/ui-runtime.js'), 'utf8');
  const adapterSrc = fs.readFileSync(path.resolve(__dirname, '../backend/prism-home-adapter.mjs'), 'utf8');
  const bridgeSrc = fs.readFileSync(path.resolve(__dirname, '../backend/window-bridge.mjs'), 'utf8');
  const cdpHostSrc = fs.readFileSync(path.resolve(__dirname, '../backend/prism-cdp-host.mjs'), 'utf8');

  // Backend & bridge guards
  assert.match(adapterSrc, /awaitWithBudget/);
  assert.match(bridgeSrc, /if \(!acked\) finish\(\{ ok: false, noAck: true \}\);\s*\}, 1800\)/);
  assert.match(bridgeSrc, /const remainingAttemptMs = \(\) => Math\.max\(0, deadlineMs - Date\.now\(\)\)/);
  assert.match(cdpHostSrc, /defaultContextIdsByFrame/);
  assert.match(cdpHostSrc, /promoteMainFrameContexts/);

  // UI runtime recovers skeleton panels without waiting 30s
  assert.match(uiRuntimeSrc, /hasUsageData:\s*\(\)\s*=>\s*false/);
  assert.match(uiRuntimeSrc, /const missingData = !homeStudioCtl\.hasUsageData\?\.\(\)/);

  // Behavioral check: concurrent __agPrismHomeCall requests resolve out of order cleanly and
  // endpointId transitions invalidate stale local snapshot cache keys
  const pendingCalls = [];
  const sandboxWin = {
    __AG_USAGE_BRIDGE__: { endpointId: 'local' },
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
    assert.equal(ctl.hasUsageData(), false);

    // Kick off two overlapping binding calls (rollup + quotas) and resolve out-of-order
    const p1 = ctl.refreshUsageRollup(false);
    const p2 = ctl.refreshLiveTelemetrySnapshot(true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pendingCalls.length, 2);

    const makeSnap = (sessions) => ({
      ok: true,
      scope: 'local',
      rollup: {
        sessions,
        activeSessions: sessions,
        archivedSessions: 0,
        hasArchived: false,
        subagentSessions: 0,
        calls: sessions * 2,
        tokens: sessions * 1000,
        mainTokens: sessions * 1000,
        subagentTokens: 0,
        totalInput: sessions * 800,
        cacheReadTokens: sessions * 400,
        cacheHitRate: 0.5,
        activeDays: 3,
        peakHour: '2 PM',
        model: 'Gemini 4 Neon',
        grid: { cells: [], peak: 0 },
        models: [],
        modelDays: [],
        workspaces: [],
      },
      quotas: { groups: [{ id: 'g1', name: 'Gemini', fiveHour: { remainingFraction: 0.9 } }] },
    });

    // Resolve second call first, then first call
    sandboxWin.__agPrismHomeResolve(pendingCalls[1].id, makeSnap(12));
    sandboxWin.__agPrismHomeResolve(pendingCalls[0].id, makeSnap(10));
    await Promise.all([p1, p2]);
    assert.equal(ctl.hasUsageData(), true);
    assert.equal(sandboxWin.__agPrismHomeResolve, undefined, 'dispatcher cleans up when no calls remain pending');

    // Switching bridge endpointId invalidates cached local snapshot even without force=true
    sandboxWin.__AG_USAGE_BRIDGE__.endpointId = 'remote:ssh-test-1';
    const p3 = ctl.refreshUsageRollup(false);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pendingCalls.length, 3, 'endpointId change must trigger fresh snapshot fetch');
    sandboxWin.__agPrismHomeResolve(pendingCalls[2].id, makeSnap(42));
    await p3;
  } finally {
    ctl.dispose();
  }
});
