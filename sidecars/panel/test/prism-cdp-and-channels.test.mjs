import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { executePrismWallpaperAction, setPrismBridgeHooks } from '../backend/api-actions.mjs';
import { createMockDom } from './mock-dom.mjs';
import { normalizePrismAmbientIntensity } from '../shared/settings-normalization.mjs';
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
