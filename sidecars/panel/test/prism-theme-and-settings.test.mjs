import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  PRISM_ACCENT_TONE_KEYS,
  PRISM_CORNER_STYLE_KEYS,
  PRISM_DARK_AURA_STYLE_KEYS,
  PRISM_LIGHT_PRESET_KEYS,
  PRISM_PALETTE_KEYS,
  mapPrismPatchToSettingsPatch,
  mapSettingsToPrismRuntimeConfig,
} from '../shared/settings-normalization.mjs';
import { normalizeFullSettings } from '../backend/config.mjs';
import {
  buildPrismModelColorMap,
  detectPrismModelCamp,
  resolvePrismChartModelColor,
} from '../src/core/prismColors.js';
import { createMockDom } from './mock-dom.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SETTINGS_PANEL_PATH = path.resolve(__dirname, '../prism/settings-panel.js');

test('Obsidian Prism settings enums, defaults, and bidirectional mappers work as expected', () => {
  assert.deepEqual(PRISM_PALETTE_KEYS, ['obsidian', 'warm']);
  assert.deepEqual(PRISM_LIGHT_PRESET_KEYS, ['crystal', 'alabaster']);
  assert.deepEqual(PRISM_DARK_AURA_STYLE_KEYS, ['prism', 'neon']);
  assert.deepEqual(PRISM_ACCENT_TONE_KEYS, ['follow', 'cobalt', 'iris', 'amber', 'mono']);
  assert.deepEqual(PRISM_CORNER_STYLE_KEYS, ['sharp', 'balanced', 'soft']);

  const defs = normalizeFullSettings({});
  assert.equal(defs.prismMascot, 'off', 'Mascots must be off by default');
  assert.equal(defs.prismWallpaperEnabled, false, 'Wallpapers Beta must be off by default');
  assert.equal(defs.prismPalette, 'obsidian');
  assert.equal(defs.prismLightPreset, 'crystal');

  const rtCfg = mapSettingsToPrismRuntimeConfig(defs);
  assert.equal(rtCfg.mascot, 'off');
  assert.equal(rtCfg.wallpaperEnabled, false);
  assert.equal(rtCfg.telemetryModule, 'off');
  assert.equal(rtCfg.periodicModelPicker, 'off');
  assert.equal(rtCfg.thoughtTranslate, 'off');
  assert.equal(rtCfg.contextMenu, false);

  const patchBack = mapPrismPatchToSettingsPatch({
    palette: 'warm',
    lightPreset: 'alabaster',
    accentTone: 'iris',
    cornerStyle: 'sharp',
    mascot: 'crab',
    wallpaperEnabled: true,
    effortSliderModule: 'on',
  });
  assert.deepEqual(patchBack, {
    prismPalette: 'warm',
    prismLightPreset: 'alabaster',
    prismAccentTone: 'iris',
    prismCornerStyle: 'sharp',
    prismMascot: 'crab',
    prismWallpaperEnabled: true,
    prismEffortSlider: 'on',
  });
});

test('prismColors.js resolves distinct dark/light HSL colors across model camps', () => {
  assert.equal(detectPrismModelCamp('gemini-2.5-pro'), 'gemini');
  assert.equal(detectPrismModelCamp('claude-3.7-sonnet'), 'claude');
  assert.equal(detectPrismModelCamp('gpt-4.1'), 'gpt');
  assert.equal(detectPrismModelCamp('deepseek-r1'), 'deepseek');

  const darkColor = resolvePrismChartModelColor('gemini-2.5-pro', { isDark: true });
  const lightColor = resolvePrismChartModelColor('gemini-2.5-pro', { isDark: false });
  assert.match(darkColor, /^hsl\(/);
  assert.match(lightColor, /^hsl\(/);
  assert.notEqual(darkColor, lightColor);

  const map = buildPrismModelColorMap(['gemini-2.5-pro', 'claude-3.7-sonnet', 'gpt-4.1', 'deepseek-r1'], {
    isDark: true,
  });
  assert.equal(new Set(map.values()).size, 4);
});

test('settings-panel.js exposes only in-scope controls and expands with zero ReferenceErrors', () => {
  // Minimal DOM mock to mount & expand the Settings section and verify zero ReferenceErrors
  const makeEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      className: '',
      hidden: false,
      style: { setProperty() {}, removeProperty() {} },
      children: [],
      parentElement: null,
      parentNode: null,
      textContent: '',
      innerHTML: '',
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach((c) => this._set.add(c)); },
        remove(...cs) { cs.forEach((c) => this._set.delete(c)); },
        contains(c) { return this._set.has(c); },
      },
      setAttribute(k, v) { attrs.set(String(k), String(v)); },
      getAttribute(k) { return attrs.get(String(k)) ?? null; },
      hasAttribute(k) { return attrs.has(String(k)); },
      removeAttribute(k) { attrs.delete(String(k)); },
      appendChild(c) {
        c.parentElement = el;
        c.parentNode = el;
        el.children.push(c);
        return c;
      },
      removeChild(c) {
        el.children = el.children.filter((x) => x !== c);
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener() {},
      dispatchEvent(ev) {
        for (const fn of listeners.get(ev?.type) || []) fn(ev);
      },
      remove() {
        if (el.parentElement) el.parentElement.removeChild(el);
      },
      querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
      _matches(sel) {
        for (const sub of sel.split(',').map((s) => s.trim())) {
          if (sub === 'div.p-6' && el.tagName === 'DIV' && String(el.className).includes('p-6')) return true;
          if (sub === 'div.space-y-2' && el.tagName === 'DIV' && String(el.className).includes('space-y-2')) return true;
          if (sub === '[role="dialog"]' && el.getAttribute('role') === 'dialog') return true;
          if (sub === '[role="dialog"] h2' && el.tagName === 'H2') return true;
          const mAttr = sub.match(/^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i);
          if (mAttr && (mAttr[2] !== undefined ? el.getAttribute(mAttr[1]) === mAttr[2] : el.hasAttribute(mAttr[1]))) return true;
          if (sub === 'button[data-ag-cs-key]' && el.tagName === 'BUTTON' && el.hasAttribute('data-ag-cs-key')) return true;
        }
        return false;
      },
      querySelectorAll(sel) {
        const res = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            if (c._matches(sel)) res.push(c);
            walk(c);
          }
        };
        walk(el);
        return res;
      },
      closest(sel) {
        for (let cur = el; cur; cur = cur.parentElement) {
          if (cur._matches(sel)) return cur;
        }
        return null;
      },
      get isConnected() { return true; },
      get firstChild() { return el.children[0] || null; },
    };
    return el;
  };

  const doc = makeEl('HTML');
  const head = makeEl('HEAD');
  const body = makeEl('BODY');
  doc.head = head;
  doc.body = body;
  doc.documentElement = doc;
  const dlg = makeEl('DIV');
  dlg.setAttribute('role', 'dialog');
  const panel = makeEl('DIV');
  panel.className = 'p-6';
  const h2 = makeEl('H2');
  h2.textContent = 'Appearance';
  const spaceDiv = makeEl('DIV');
  spaceDiv.className = 'space-y-2';
  panel.appendChild(h2);
  panel.appendChild(spaceDiv);
  dlg.appendChild(panel);
  body.appendChild(dlg);
  doc.appendChild(head);
  doc.appendChild(body);
  doc.getElementById = (id) => {
    const find = (n) => {
      if (n.id === id) return n;
      for (const c of n.children || []) {
        const hit = find(c);
        if (hit) return hit;
      }
      return null;
    };
    return find(doc);
  };
  doc.createElement = (tag) => makeEl(tag);

  const memStore = new Map();
  const sandbox = {
    document: doc,
    WeakSet,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    JSON,
    Date,
    Math,
    RegExp,
    Error,
    Promise,
    setTimeout,
    clearTimeout,
    localStorage: {
      getItem: (k) => memStore.get(k) ?? null,
      setItem: (k, v) => memStore.set(k, String(v)),
      removeItem: (k) => memStore.delete(k),
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  vm.runInNewContext(fs.readFileSync(SETTINGS_PANEL_PATH, 'utf8'), sandbox);
  const panelMod = sandbox.__agPrismSettingsPanel;
  assert.ok(panelMod, 'settings-panel.js should register __agPrismSettingsPanel');
  assert.equal(panelMod.PRISM_SETTINGS_SCHEMA.mascot.default, 'off');
  assert.equal('thoughtTranslate' in panelMod.PRISM_SETTINGS_SCHEMA, false);
  assert.equal('periodicModelPicker' in panelMod.PRISM_SETTINGS_SCHEMA, false);
  assert.equal('telemetryModule' in panelMod.PRISM_SETTINGS_SCHEMA, false);
  assert.equal('autoUpdate' in panelMod.PRISM_SETTINGS_SCHEMA, false);

  panelMod.mountOrSyncSettingsSection({
    version: '1.0.8-beta.3',
    getLang: () => 'en',
    uiText: () => ({}),
    isZh: () => false,
    i18nCore: null,
    formatSettingsSummary: () => 'Obsidian · Crystal',
    resolveSettingRowActiveValue: (k) => panelMod.PRISM_SETTINGS_SCHEMA[k]?.default,
    isSettingButtonMatch: () => false,
    saveSetting: () => {},
    saveSettingsBatch: () => {},
    getThoughtTranslateMode: () => 'off',
    handledGroupClicks: new WeakSet(),
    runSettingsGroupGlide: () => {},
    runGuardedMut: (fn) => fn(),
    lazyFold: false,
  });
  const sec = doc.getElementById(panelMod.SETTINGS_SEC_ID);
  assert.ok(sec, 'Settings section must mount cleanly');
  assert.equal(sec.getAttribute('data-body-built'), '1', 'Expanded settings body must build cleanly with 0 errors');
});

test('v2.39.0 Prism alignment: style.css, Settings Search chrome, Customize Sidebar, and plan-locked model guards', () => {
  const styleCss = fs.readFileSync(path.resolve(__dirname, '../prism/style.css'), 'utf8');
  const uiRuntimeSrc = fs.readFileSync(path.resolve(__dirname, '../prism/ui-runtime.js'), 'utf8');
  const effortSrc = fs.readFileSync(path.resolve(__dirname, '../prism/effort-slider/upstream-client.js'), 'utf8');
  const glyphSrc = fs.readFileSync(path.resolve(__dirname, '../prism/model-glyph-crystal.js'), 'utf8');
  const enhancerSrc = fs.readFileSync(path.resolve(__dirname, '../prism/host-workbench-enhancer.js'), 'utf8');

  // 1. style.css assertions for v2.39.0 redesigned sidebar, customize-sidebar-menu, settings-search-input, and star button
  assert.ok(styleCss.includes('--row-bg:var(--sidebar,var(--ag-cs-sidebar))'), 'Default sidebar row must sync --row-bg');
  assert.ok(styleCss.includes('--row-bg:var(--ag-cs-row-hover-bg)'), 'Hovered sidebar row must sync opaque --row-bg');
  assert.ok(styleCss.includes('--row-bg:var(--ag-cs-row-sel-bg)'), 'Selected sidebar row must sync opaque --row-bg');
  assert.ok(styleCss.includes('[data-testid="plugins-section-header"]'), 'Plugins section header must be styled and hidden when collapsed');
  assert.ok(styleCss.includes('[data-testid="session-status-group-toggle"]'), 'Group By: Status toggle must be styled');
  assert.ok(styleCss.includes('.agy-overlay:not([data-testid="customize-sidebar-menu"]) [role="menuitemcheckbox"]'), 'Muted checkbox rule must exclude customize-sidebar-menu so specificity does not override switch contrast');
  assert.ok(styleCss.includes('[data-testid="customize-sidebar-menu"] [role="menuitemcheckbox"]'), 'Customize Sidebar switches must preserve foreground contrast');
  assert.ok(styleCss.includes('& button:not([role="switch"]){min-height:auto !important;padding:2px !important;}'), 'Customize Sidebar inline info buttons stay compact without altering switch button padding');
  assert.ok(styleCss.includes(':not([data-testid="settings-search-input"])'), 'Settings search input must be excluded from generic dialog input border override');
  assert.ok(styleCss.includes(':has(.ag-pt-star-btn) .agy-row-actions:not([data-flow-actions="true"])'), 'Hover row actions must reserve right padding for star button');

  // 2. ui-runtime.js & model selector plan-locked guards
  assert.ok(uiRuntimeSrc.includes('customize-sidebar-button') && uiRuntimeSrc.includes('context-usage-indicator'), 'ui-runtime must skip customize-sidebar-button and context-usage-indicator from animated icon replacement');
  assert.ok(effortSrc.includes('model-selector-plan-locked-item'), 'effort-slider must skip plan-locked model items');
  assert.ok(glyphSrc.includes('model-selector-plan-locked-item'), 'model-glyph-crystal must skip plan-locked model items');

  // 3. host-workbench-enhancer syncSettingsDialogChrome with v2.39.0 settings-sidebar + active Settings Search
  const makeEl = (tag) => {
    const attrs = new Map();
    const classes = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      nodeType: 1,
      children: [],
      parentElement: null,
      textContent: '',
      hidden: false,
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); },
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      hasAttribute: (k) => attrs.has(k),
      appendChild(c) { c.parentElement = el; el.children.push(c); return c; },
      _matches(sel) {
        for (const part of String(sel).split(',').map((s) => s.trim()).filter(Boolean)) {
          if (part === '[role="dialog"]' && attrs.get('role') === 'dialog') return true;
          if (part === '[data-testid="settings-sidebar"]' && attrs.get('data-testid') === 'settings-sidebar') return true;
          if (part === '[data-testid="settings-main-scroller"]' && attrs.get('data-testid') === 'settings-main-scroller') return true;
          if (part === '[data-testid="settings-search-results"]' && attrs.get('data-testid') === 'settings-search-results') return true;
          if (part === '[data-testid="settings-search-empty"]' && attrs.get('data-testid') === 'settings-search-empty') return true;
          if (part === 'button' && el.tagName === 'BUTTON') return true;
          if (part === '[role="tab"]' && attrs.get('role') === 'tab') return true;
          if (part === '[role="menuitem"]' && attrs.get('role') === 'menuitem') return true;
          if (part === 'div.p-6' && el.tagName === 'DIV' && classes.has('p-6')) return true;
          if (part === 'h2' && el.tagName === 'H2') return true;
          const attrMatch = /^\[([a-z0-9_-]+)\]$/.exec(part);
          if (attrMatch && attrs.has(attrMatch[1])) return true;
        }
        return false;
      },
      querySelectorAll(sel) {
        const res = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            if (c._matches(sel)) res.push(c);
            walk(c);
          }
        };
        walk(el);
        return res;
      },
      querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
      closest(sel) {
        for (let cur = el; cur; cur = cur.parentElement) {
          if (cur._matches(sel)) return cur;
        }
        return null;
      },
    };
    return el;
  };

  const doc = makeEl('HTML');
  const dlg = makeEl('DIV');
  dlg.setAttribute('role', 'dialog');
  const sidebar = makeEl('DIV');
  sidebar.setAttribute('data-testid', 'settings-sidebar');
  const searchResults = makeEl('DIV');
  searchResults.setAttribute('data-testid', 'settings-search-results');
  const resultBtn = makeEl('BUTTON');
  resultBtn.textContent = 'Appearance';
  resultBtn.setAttribute('aria-selected', 'true');
  searchResults.appendChild(resultBtn);
  sidebar.appendChild(searchResults);

  const mainScroller = makeEl('DIV');
  mainScroller.setAttribute('data-testid', 'settings-main-scroller');
  const panel = makeEl('DIV');
  panel.className = 'p-6';
  const h2 = makeEl('H2');
  h2.textContent = 'Appearance';
  panel.appendChild(h2);
  mainScroller.appendChild(panel);
  dlg.appendChild(sidebar);
  dlg.appendChild(mainScroller);
  doc.appendChild(dlg);

  const sandbox = { document: doc, Array, Object, String, Number, Boolean, Set, Map, WeakSet, WeakMap, RegExp, Math, Date, console };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(enhancerSrc, sandbox, { filename: 'host-workbench-enhancer.js' });
  sandbox.__agPrismHostEnhancer.syncSettingsDialogChrome(doc);

  assert.equal(dlg.getAttribute('data-ag-cs-settings-dlg'), '1', 'Settings dialog tagged via settings-sidebar/scroller');
  assert.equal(sidebar.getAttribute('data-ag-cs-settings-nav'), '1', 'settings-sidebar stays tagged even during active Settings Search');
  assert.equal(resultBtn.getAttribute('data-ag-cs-nav-active'), null, 'Search result inside settings-search-results must NOT be marked active nav button');
});

test('model-glyph-crystal defers to Antigravity native model icons and avoids duplicate logos', () => {
  const glyphSrc = fs.readFileSync(path.resolve(__dirname, '../prism/model-glyph-crystal.js'), 'utf8');
  const { document } = createMockDom();
  const sandbox = {
    document,
    HTMLTemplateElement: undefined,
    performance: { now: () => Date.now() },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    Array,
    Object,
    String,
    Number,
    Boolean,
    Set,
    Map,
    WeakSet,
    WeakMap,
    RegExp,
    Math,
    Date,
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(glyphSrc, sandbox, { filename: 'model-glyph-crystal.js' });

  const mod = sandbox.__agPrismModelGlyphCrystal;
  assert.ok(mod?.createModelGlyphCrystalController, 'model-glyph-crystal must export controller factory');
  const ctrl = mod.createModelGlyphCrystalController({
    animatedIcons: null,
    crystalPrismCore: null,
    isDestroyed: () => false,
    isComposerRestyleEnabled: () => true,
    isZh: () => false,
    isDarkTheme: () => true,
    motionReduced: () => true,
    getMinFrameGapMs: () => 16,
    canMountRealCanvas: () => false,
    getLastPointerPos: () => null,
    setAttrIfChanged: (el, k, v) => el.setAttribute(k, v),
    getCfg: () => ({}),
  });

  // 1. Dropdown panel with native icons + Orchestrator spacer slot
  const nativePanel = document.createElement('div');
  nativePanel.setAttribute('data-testid', 'model-selector-panel');

  const mkNativeRow = (labelText, withNativeImg = true, staleGlyph = false) => {
    const row = document.createElement('div');
    row.setAttribute('role', 'menuitem');
    if (staleGlyph) {
      const stale = document.createElement('span');
      stale.className = 'ag-cs-model-glyph ag-cs-panel-row-glyph';
      row.appendChild(stale);
    }
    if (withNativeImg) {
      const img = document.createElement('img');
      img.setAttribute('data-icon', '');
      img.setAttribute('data-testid', 'model-selector-icon');
      row.appendChild(img);
    } else {
      const spacer = document.createElement('span');
      spacer.setAttribute('data-icon', '');
      spacer.setAttribute('aria-hidden', 'true');
      row.appendChild(spacer);
    }
    const lbl = document.createElement('span');
    lbl.textContent = labelText;
    row.appendChild(lbl);
    return row;
  };

  nativePanel.appendChild(mkNativeRow('Gemini 4 Neon High', true));
  nativePanel.appendChild(mkNativeRow('Claude Opus 5.5 Medium', true));
  nativePanel.appendChild(mkNativeRow('Orchestrator Gemini 4 Neon High', false, true));

  ctrl.syncPanelRowGlyphs(nativePanel);
  assert.equal(
    nativePanel.querySelectorAll('.ag-cs-panel-row-glyph').length,
    0,
    'Panel with native model-selector-icon elements must not inject or keep .ag-cs-panel-row-glyph'
  );

  // 2. Dropdown panel without native icons (legacy/mocked fallback)
  const legacyPanel = document.createElement('div');
  legacyPanel.setAttribute('data-testid', 'model-selector-panel');
  const mkLegacyRow = (labelText) => {
    const row = document.createElement('div');
    row.setAttribute('role', 'menuitem');
    const lbl = document.createElement('span');
    lbl.textContent = labelText;
    row.appendChild(lbl);
    return row;
  };
  const legacyGemini = mkLegacyRow('Gemini 4 Neon High');
  const legacyClaude = mkLegacyRow('Claude Opus 5.5 Medium');
  legacyPanel.appendChild(legacyGemini);
  legacyPanel.appendChild(legacyClaude);

  ctrl.syncPanelRowGlyphs(legacyPanel);
  assert.equal(legacyGemini.querySelectorAll('.ag-cs-panel-row-glyph').length, 1);
  assert.equal(legacyClaude.querySelectorAll('.ag-cs-panel-row-glyph').length, 1);

  // 3. Trigger button transitions between Orchestrator (no native icon) and Gemini (native icon)
  const triggerBtn = document.createElement('button');
  triggerBtn.setAttribute('data-testid', 'model-selector-trigger');
  const triggerLbl = document.createElement('span');
  triggerLbl.textContent = 'Orchestrator Gemini 4 Neon High';
  triggerBtn.appendChild(triggerLbl);

  const orchInfo = ctrl.syncModelGlyphOnButton(triggerBtn);
  assert.equal(orchInfo.isOrchestrator, true);
  assert.equal(triggerBtn.querySelectorAll('.ag-cs-model-glyph').length, 1);
  assert.equal(triggerBtn.querySelector('.ag-cs-model-glyph').getAttribute('data-brand'), 'antigravity');

  triggerLbl.textContent = 'Gemini 4 Neon High';
  const nativeTriggerImg = document.createElement('img');
  nativeTriggerImg.setAttribute('data-icon', '');
  nativeTriggerImg.setAttribute('data-testid', 'model-selector-icon');
  triggerBtn.insertBefore(nativeTriggerImg, triggerLbl);

  const gemInfo = ctrl.syncModelGlyphOnButton(triggerBtn);
  assert.equal(triggerBtn.querySelectorAll('.ag-cs-model-glyph').length, 0, 'Native trigger icon must remove .ag-cs-model-glyph');
  assert.equal(gemInfo.brand, 'gemini');
  assert.equal(gemInfo.tier, 'high');

  triggerBtn.removeChild(nativeTriggerImg);
  triggerLbl.textContent = 'Orchestrator Gemini 4 Neon High';
  const backToOrchInfo = ctrl.syncModelGlyphOnButton(triggerBtn);
  assert.equal(backToOrchInfo.isOrchestrator, true);
  assert.equal(triggerBtn.querySelectorAll('.ag-cs-model-glyph').length, 1, 'Switching back to Orchestrator without native icon restores single .ag-cs-model-glyph');
});
