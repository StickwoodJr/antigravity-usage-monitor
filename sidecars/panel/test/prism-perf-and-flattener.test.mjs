/**
 * Obsidian Prism v1.0.9 CSS flattener, selector hygiene, shader dither, and Ch26 Host Perf tests.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  buildPrismChannel1Expression,
  buildPrismHostPerfExpression,
  compactCss,
  HOST_PERF_REMOVE_EXPRESSION,
} from '../prism/prism-bundler.mjs';
import {
  mapPrismPatchToSettingsPatch,
  mapSettingsToPrismRuntimeConfig,
} from '../shared/settings-normalization.mjs';
import {
  createDefaultSettingsObject,
  normalizeFullSettings,
} from '../backend/settings-schema.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const cssFlatten = require('../prism/css-flatten.cjs');

test('css-flatten.cjs flattens nested CSS and expands top-level :is() cleanly', () => {
  const nested = 'html[data-ag-cs-style]{& .foo,& .bar{color:red;}& :is(a,b){opacity:.5;}}';
  const flat = cssFlatten.flattenNestedCss(nested);
  assert.ok(!flat.includes('& '), 'Flattened CSS must resolve & nesting');
  const expanded = cssFlatten.expandTopLevelIsCss('html[data-ag-cs-style] :is(a,b){opacity:.5;}');
  assert.ok(
    expanded.includes('html[data-ag-cs-style] a,html[data-ag-cs-style] b{opacity:.5;}'),
    'expandTopLevelIsCss should expand safe top-level :is() groups'
  );
  const compacted = compactCss(nested);
  assert.ok(compacted.includes('html[data-ag-cs-style] .foo'), 'compactCss flattens nested rules');

  const styleCss = fs.readFileSync(path.resolve(__dirname, '../prism/style.css'), 'utf8');
  const ch1 = buildPrismChannel1Expression({ hostMode: 'on' });
  assert.ok(ch1.expression.includes('1.0.9'), 'Bundler version bumped to 1.0.9');
  assert.ok(ch1.expression.includes('.agy-scroll-bottom'), 'Compiled Channel 1 expression includes flattened .agy-scroll-bottom rule');
  const flatStyle = compactCss(styleCss);
  assert.ok(flatStyle.includes('.agy-scroll-bottom'), 'compactCss output includes .agy-scroll-bottom');
  assert.match(
    flatStyle,
    /html\[data-ag-cs-style\]\s+\[data-testid="new-conversation-button"\]\s+(?:kbd|\.agy-shortcut-keycap)[^{]*\{display:none\s*!important;?\}/,
    'Flattened style.css hides the New Conversation shortcut keycap'
  );
  assert.equal(/:has\(/.test(flatStyle), false, 'Compiled style.css contains zero :has() selectors');
});

test('style.css has zero :has() and zero universal * selectors while keeping #376 & #356 polish', () => {
  const styleCss = fs.readFileSync(path.resolve(__dirname, '../prism/style.css'), 'utf8');
  const withoutComments = styleCss.replace(/\/\*[\s\S]*?\*\//g, '');

  assert.equal(/:has\(/.test(withoutComments), false, 'style.css must contain zero :has() selectors');
  // Strip property values inside simple blocks / check selector-position `*` (outside `*=` attr matching)
  const flattened = compactCss(styleCss);
  const selectorTokens = flattened
    .split('}')
    .map((chunk) => {
      const idx = chunk.indexOf('{');
      return idx >= 0 ? chunk.slice(0, idx) : '';
    })
    .filter(Boolean);
  const universalSelectors = selectorTokens.filter((sel) => /(?:^|[\s>+~,(])\*(?!\=)/.test(sel));
  assert.deepEqual(universalSelectors, [], `style.css must not contain universal * selectors: ${universalSelectors.join('\n')}`);

  assert.ok(
    styleCss.includes('contain:layout style paint;z-index:24 !important'),
    '.agy-scroll-bottom includes PR #376 containment & z-index'
  );
  assert.ok(
    styleCss.includes('& .agy-scroll-bottom>.ag-cs-prism-rim-cv{inset:0 !important;width:100% !important;height:100% !important;}'),
    '.agy-scroll-bottom>.ag-cs-prism-rim-cv sets inset:0'
  );
  assert.ok(
    styleCss.includes('&:not([data-ag-cs-palette="host"]) :is(.agy-overlay:not([data-hover-card-popup]):not([data-testid="model-selector-panel"]),[data-testid="permissions-menu"],[data-testid="context-menu-popup"],[data-testid="context-menu-submenu-popup"]){background:0 0 !important;border:0 !important;'),
    '#356 light-theme double-border fix present'
  );
});

test('ripple-core.js uses 3-channel decorrelated triangular PDF dither (d3)', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../prism/ripple-core.js'), 'utf8');
  assert.ok(src.includes('vec3 d3 = vec3('), 'ripple-core.js must use 3-channel d3 vector');
  assert.ok(src.includes('smoothstep(0.0006, 0.008, outAlpha)'), 'ripple-core.js smoothstep alpha gate updated');
  assert.equal(src.includes('float tpdf ='), false, 'Legacy 1-channel tpdf removed');
});

test('pinned-tabs.js tags data-ag-pt-has-star/status/actions and cleans them on destroy', () => {
  const makeNode = (tagName = 'DIV') => {
    const attrs = new Map();
    const children = [];
    return {
      tagName,
      nodeType: 1,
      children,
      parentNode: null,
      style: { setProperty() {}, removeProperty() {}, cssText: '' },
      className: '',
      dataset: {},
      attributes: attrs,
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      appendChild(child) {
        child.parentNode = this;
        children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = children.indexOf(child);
        if (idx >= 0) children.splice(idx, 1);
        child.parentNode = null;
      },
      remove() {
        if (this.parentNode) this.parentNode.removeChild(this);
      },
      addEventListener() {},
      closest() {
        return null;
      },
      querySelector(sel) {
        for (const ch of children) {
          if (sel === '.agy-row-status' && ch.className.includes('agy-row-status')) return ch;
          if (sel === '.agy-row-actions' && ch.className.includes('agy-row-actions')) return ch;
          if (sel === '.ag-pt-star-btn' && ch.className.includes('ag-pt-star-btn')) return ch;
        }
        return null;
      },
      querySelectorAll(sel) {
        return children.filter((ch) => sel.includes(ch.className));
      },
      get firstChild() {
        return children[0] || null;
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, width: 100, height: 28 };
      },
    };
  };

  const row = makeNode('DIV');
  row.setAttribute('data-testid', 'conversation-row-sidebar');
  row.setAttribute('data-cascade-id', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  const statusEl = makeNode('SPAN');
  statusEl.className = 'agy-row-status';
  const actionsEl = makeNode('DIV');
  actionsEl.className = 'agy-row-actions';
  row.appendChild(statusEl);
  row.appendChild(actionsEl);

  const doc = {
    documentElement: makeNode('HTML'),
    body: makeNode('BODY'),
    createElement: (tag) => makeNode(tag.toUpperCase()),
    createElementNS: (_ns, tag) => makeNode(tag.toUpperCase()),
    getElementById: () => null,
    querySelector: (sel) => (sel === '[data-testid="conversation-row-sidebar"]' ? row : null),
    querySelectorAll: (sel) => {
      if (sel.includes('conversation-row-sidebar')) return [row];
      if (sel.includes('data-ag-pt-has-star')) return [row];
      if (sel.includes('.ag-pt-star-btn')) return row.children.filter((c) => c.className === 'ag-pt-star-btn');
      return [];
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const storage = new Map();
  const sandbox = {
    globalThis: null,
    window: null,
    document: doc,
    location: { href: 'vscode-file://vscode-app/index.html' },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    performance: { now: () => 0 },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    MutationObserver: undefined,
    ResizeObserver: undefined,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  const src = fs.readFileSync(path.resolve(__dirname, '../prism/pinned-tabs.js'), 'utf8');
  vm.runInNewContext(src, sandbox);
  const pt = sandbox.__agPrismPinnedTabs;
  assert.ok(pt, 'pinned-tabs.js should expose __agPrismPinnedTabs');
  pt.sync({ pinnedTabs: 'on' });

  assert.equal(row.getAttribute('data-ag-pt-has-star'), '1', 'Row tagged with data-ag-pt-has-star');
  assert.equal(row.getAttribute('data-ag-pt-has-status'), '1', 'Row tagged with data-ag-pt-has-status');
  assert.equal(row.getAttribute('data-ag-pt-has-actions'), '1', 'Row tagged with data-ag-pt-has-actions');

  pt.destroy();
  assert.equal(row.getAttribute('data-ag-pt-has-star'), null, 'data-ag-pt-has-star removed on destroy');
  assert.equal(row.getAttribute('data-ag-pt-has-status'), null, 'data-ag-pt-has-status removed on destroy');
  assert.equal(row.getAttribute('data-ag-pt-has-actions'), null, 'data-ag-pt-has-actions removed on destroy');
});

test('hostPerf Ch26 defaults strictly to off (0 B), normalizes settings, and mounts/cleans up in VM', () => {
  const def = createDefaultSettingsObject();
  assert.equal(def.prismHostPerf, 'off', 'prismHostPerf defaults to off');
  assert.equal(normalizeFullSettings({ prismHostPerf: true }).prismHostPerf, 'on');
  assert.equal(normalizeFullSettings({ prismHostPerf: 'off' }).prismHostPerf, 'off');
  assert.equal(mapSettingsToPrismRuntimeConfig(def).hostPerf, 'off');
  assert.deepEqual(mapPrismPatchToSettingsPatch({ hostPerf: true }), { prismHostPerf: 'on' });

  assert.equal(buildPrismHostPerfExpression({}), '', 'Empty when hostPerf omitted');
  assert.equal(buildPrismHostPerfExpression({ hostPerf: 'off' }), '', 'Strict 0 B when off');
  assert.equal(buildPrismHostPerfExpression({ hostPerf: false }), '', 'Strict 0 B when false');

  const mountExpr = buildPrismHostPerfExpression({ hostPerf: 'on', performanceMode: 'performance' });
  assert.ok(mountExpr.length > 100, 'Produces valid expression when enabled');

  const stylesById = new Map();
  const makeEl = (tagName = 'DIV') => {
    const attrs = new Map();
    const children = [];
    return {
      tagName,
      nodeType: 1,
      children,
      parentNode: null,
      style: {},
      className: '',
      textContent: '',
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      appendChild(ch) {
        ch.parentNode = this;
        children.push(ch);
        if (ch.id) stylesById.set(ch.id, ch);
        return ch;
      },
      remove() {
        if (this.id) stylesById.delete(this.id);
        this.parentNode = null;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    };
  };
  const docRoot = makeEl('HTML');
  const head = makeEl('HEAD');
  const doc = {
    documentElement: docRoot,
    head,
    body: makeEl('BODY'),
    title: 'Antigravity',
    hasFocus: () => true,
    getElementById: (id) => stylesById.get(id) || null,
    createElement: (tag) => makeEl(tag.toUpperCase()),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };

  const sandbox = {
    globalThis: null,
    window: null,
    self: null,
    top: null,
    document: doc,
    location: { href: 'vscode-file://vscode-app/index.html' },
    performance: { now: () => 0 },
    WeakSet,
    WeakMap,
    Set,
    Map,
    setTimeout,
    clearTimeout,
    addEventListener() {},
    removeEventListener() {},
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.top = sandbox;

  const mountRes = vm.runInNewContext(mountExpr, sandbox);
  assert.equal(mountRes.ok, true, 'hostPerf mounts cleanly');
  assert.equal(mountRes.status, 'mounted');
  assert.equal(docRoot.getAttribute('data-ag-cs-host-perf'), '1', 'Host perf attribute set on mount');
  assert.ok(stylesById.has('ag-prism-host-perf-css'), 'Host perf style element injected');

  const removeRes = vm.runInNewContext(HOST_PERF_REMOVE_EXPRESSION, sandbox);
  assert.equal(removeRes.ok, true);
  assert.equal(removeRes.status, 'off');
  assert.equal(docRoot.getAttribute('data-ag-cs-host-perf'), null, 'Host perf attribute removed on off');
  assert.equal(stylesById.has('ag-prism-host-perf-css'), false, 'Host perf style element removed on off');
  assert.equal(sandbox.__agPrismHostPerf, undefined, 'Global reference cleaned up');
});
