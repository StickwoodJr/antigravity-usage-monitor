import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createMockDom } from './mock-dom.mjs';
import {
  mapPrismPatchToSettingsPatch,
  mapSettingsToPrismRuntimeConfig,
} from '../shared/settings-normalization.mjs';
import { normalizeFullSettings } from '../backend/settings-schema.mjs';
import { buildPrismChannel1Expression } from '../prism/prism-bundler.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUX_SPLIT_PATH = path.resolve(__dirname, '../prism/aux-split.js');
const STORAGE_KEY = 'ag-prism:aux-split.v1';

function createStorageMock() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

function mountAuxSplitSandbox({
  host = '127.0.0.1:45929',
  activeTab = 'terminal', // 'terminal' | 'usage'
  mountSlotInitially = true,
  secondSidecar = false,
  sidecarOnly = false,
  terminalOnly = false,
  auxWidth = 584,
  auxHeight = 757,
  initialStorage = null,
} = {}) {
  const { body, document, docListeners } = createMockDom({
    onCreateElement(node) {
      node.dataset = {};
      node.hidden = false;
      const origStyleSet = node.style.setProperty;
      const propMap = new Map();
      node.style.setProperty = (k, v) => {
        propMap.set(k, String(v));
        node.style[k] = String(v);
        if (typeof origStyleSet === 'function') origStyleSet.call(node.style, k, v);
      };
      node.style.getPropertyValue = (k) => propMap.get(k) || '';
      node.style.removeProperty = (k) => {
        propMap.delete(k);
        delete node.style[k];
      };
      node.click = () => {
        const ev = {
          type: 'click',
          button: 0,
          target: node,
          defaultPrevented: false,
          propagationStopped: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this.propagationStopped = true; },
          stopImmediatePropagation() { this.propagationStopped = true; },
        };
        node.dispatchEvent(ev);
        return ev;
      };
    },
  });

  const enhanceStyle = (node) => {
    const propMap = new Map();
    node.style.setProperty = (k, v) => {
      propMap.set(k, String(v));
      node.style[k] = String(v);
    };
    node.style.getPropertyValue = (k) => propMap.get(k) || '';
    node.style.removeProperty = (k) => {
      propMap.delete(k);
      delete node.style[k];
    };
    return node;
  };

  // Build exact live Antigravity aux-pane-split DOM hierarchy
  const sheet = document.createElement('div');
  sheet.className = 'agy-sheet';
  sheet.setRect({ left: 257, right: 1440, top: 0, bottom: auxHeight, width: 1183, height: auxHeight });

  const split = document.createElement('div');
  split.setAttribute('data-testid', 'aux-pane-split');
  split.setRect({ left: 257, right: 1440, top: 0, bottom: auxHeight, width: 1183, height: auxHeight });

  const leftChat = document.createElement('div');
  leftChat.setRect({ left: 257, right: 848, top: 0, bottom: auxHeight, width: 591, height: auxHeight });

  const sashNative = document.createElement('div');
  sashNative.setAttribute('data-testid', 'aux-pane-sash');

  const auxPane = document.createElement('div');
  auxPane.setRect({ left: 849, right: 849 + auxWidth, top: 0, bottom: auxHeight, width: auxWidth, height: auxHeight });

  const shell = document.createElement('div');
  shell.className = 'h-full w-full flex flex-col browser-hole-ancestor';
  shell.setRect({ left: 849, right: 849 + auxWidth, top: 0, bottom: auxHeight - 8, width: auxWidth, height: auxHeight - 8 });

  const header = document.createElement('div');
  header.className = 'agy-layout-vars shrink-0 flex items-center gap-0.5 border-b pl-1.5 pr-20';
  header.setRect({ left: 849, right: 849 + auxWidth, top: 0, bottom: 40, width: auxWidth, height: 40 });

  const scroller = document.createElement('div');
  scroller.setAttribute('data-testid', 'side-panel-tab-strip-scroller');
  scroller.setRect({ left: 855, right: 1200, top: 2, bottom: 38, width: 345, height: 36 });

  const bodyEl = enhanceStyle(document.createElement('div'));
  bodyEl.className = 'flex-grow basis-0 overflow-hidden';
  bodyEl.setRect({ left: 849, right: 849 + auxWidth, top: 40, bottom: auxHeight - 8, width: auxWidth, height: auxHeight - 48 });

  header.appendChild(scroller);
  shell.appendChild(header);
  shell.appendChild(bodyEl);
  auxPane.appendChild(shell);
  split.appendChild(leftChat);
  split.appendChild(sashNative);
  split.appendChild(auxPane);
  sheet.appendChild(split);

  const slotHost = document.createElement('div');
  slotHost.className = 'absolute inset-0 pointer-events-none overflow-clip z-20';
  slotHost.setRect({ left: 257, right: 1440, top: 0, bottom: auxHeight, width: 1183, height: auxHeight });
  sheet.appendChild(slotHost);
  body.appendChild(sheet);

  let currentActive = activeTab;
  let slotEl = null;
  let iframeFocused = false;
  const tabRecords = {};
  const tabClicks = [];

  const mountSlot = (src = 'http://127.0.0.1:37441/?conversationId=abc', title = 'Usage Monitor') => {
    if (slotEl) return slotEl;
    slotEl = enhanceStyle(document.createElement('div'));
    slotEl.setAttribute('data-testid', 'sidecar-iframe-slot');
    slotEl.offsetParent = slotHost;
    slotEl.setRect({ left: 849, right: 849 + auxWidth, top: 40, bottom: auxHeight - 8, width: auxWidth, height: auxHeight - 48 });
    const iframe = document.createElement('iframe');
    iframe.setAttribute('data-testid', 'sidecar-iframe');
    iframe.setAttribute('src', src);
    iframe.setAttribute('title', title);
    iframe.focus = () => { iframeFocused = true; };
    slotEl.appendChild(iframe);
    slotHost.appendChild(slotEl);
    return slotEl;
  };

  if (mountSlotInitially && !terminalOnly) {
    mountSlot();
  }

  const updateActiveClasses = () => {
    for (const [key, rec] of Object.entries(tabRecords)) {
      const isAct = key === currentActive;
      rec.el.className = isAct
        ? 'agy-aux-tab group relative flex shrink-0 bg-secondary text-foreground'
        : 'agy-aux-tab group relative flex shrink-0 bg-transparent text-secondary-foreground';
    }
  };

  const addTab = (key, tabId, label) => {
    const tabWrap = document.createElement('div');
    const btn = document.createElement('button');
    btn.setAttribute('type', 'button');
    btn.setAttribute('data-tab-id', tabId);
    btn.setAttribute('title', label);
    btn.textContent = label;
    btn.click = () => {
      tabClicks.push(tabId);
      const ev = {
        type: 'click',
        button: 0,
        target: btn,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
        stopImmediatePropagation() { this.propagationStopped = true; },
      };
      // Fire document capture listeners first (simulating real browser capture phase)
      const cap = docListeners.get('click') || [];
      for (const fn of [...cap]) {
        fn(ev);
      }
      if (!ev.propagationStopped && !ev.defaultPrevented) {
        currentActive = key;
        if (tabId.startsWith('sidecar__')) {
          mountSlot(
            tabId.endsWith('/efficiency')
              ? 'http://127.0.0.1:37441/efficiency?conversationId=abc'
              : 'http://127.0.0.1:37441/?conversationId=abc',
            label
          );
        }
        updateActiveClasses();
      }
      return ev;
    };
    tabWrap.appendChild(btn);
    scroller.appendChild(tabWrap);
    tabRecords[key] = { el: tabWrap, btn, id: tabId };
  };

  if (!terminalOnly) {
    addTab('usage', 'sidecar__usage-monitor/panel__/', 'Usage Monitor');
  }
  if (secondSidecar) {
    addTab('efficiency', 'sidecar__usage-monitor/panel__/efficiency', 'Usage Efficiency');
  }
  if (!sidecarOnly) {
    addTab('terminal', 'terminal__split-mock-terminal-1', 'gstickwood@gstickwood-VM');
  }
  updateActiveClasses();

  const localStorage = createStorageMock();
  if (initialStorage) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(initialStorage));
  }

  let resizeEvents = 0;
  const winListeners = new Map();
  const win = {
    location: { host, origin: `http://${host}`, pathname: '/c/abc' },
    localStorage,
    document,
    Event: class FakeEvent { constructor(type) { this.type = type; } },
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener(t, fn) {
      if (!winListeners.has(t)) return;
      winListeners.set(t, winListeners.get(t).filter((x) => x !== fn));
    },
    dispatchEvent(ev) {
      if (ev?.type === 'resize') resizeEvents += 1;
      for (const fn of winListeners.get(ev?.type) || []) fn(ev);
    },
  };

  const sandbox = {
    globalThis: null,
    window: win,
    document,
    location: win.location,
    localStorage,
    URL,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    MutationObserver: class MockMO {
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class MockRO {
      observe() {}
      disconnect() {}
    },
  };
  sandbox.globalThis = sandbox;
  win.globalThis = sandbox;

  const src = fs.readFileSync(AUX_SPLIT_PATH, 'utf8');
  vm.runInNewContext(src, sandbox, { filename: 'aux-split.js' });

  const fireDocEvent = (type, evInit = {}) => {
    const ev = {
      type,
      button: 0,
      clientX: 900,
      clientY: 20,
      target: evInit.target || body,
      key: evInit.key || '',
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      stopImmediatePropagation() { this.propagationStopped = true; },
      ...evInit,
    };
    for (const fn of [...(docListeners.get(type) || [])]) {
      fn(ev);
    }
    return ev;
  };

  return {
    api: sandbox.__agPrismAuxSplit,
    document,
    body,
    auxPane,
    shell,
    header,
    bodyEl,
    slotHost,
    getSlot: () => slotEl,
    tabRecords,
    tabClicks,
    localStorage,
    fireDocEvent,
    getCurrentActive: () => currentActive,
    wasIframeFocused: () => iframeFocused,
    getResizeEvents: () => resizeEvents,
    setAuxSize(w, h) {
      auxPane.setRect({ left: 849, right: 849 + w, top: 0, bottom: h, width: w, height: h });
      shell.setRect({ left: 849, right: 849 + w, top: 0, bottom: h - 8, width: w, height: h - 8 });
      bodyEl.setRect({ left: 849, right: 849 + w, top: 40, bottom: h - 8, width: w, height: h - 48 });
    },
  };
}

test('prismAuxSplit schema defaults, normalization, and Channel 1 bundler compilation', () => {
  const defaults = normalizeFullSettings({});
  assert.equal(defaults.prismAuxSplit, 'on');
  assert.equal(normalizeFullSettings({ prismAuxSplit: 'off' }).prismAuxSplit, 'off');

  const rtOn = mapSettingsToPrismRuntimeConfig({ prismAuxSplit: 'on' });
  assert.equal(rtOn.auxSplit, 'on');
  const rtOff = mapSettingsToPrismRuntimeConfig({ prismAuxSplit: 'off' });
  assert.equal(rtOff.auxSplit, 'off');

  assert.deepEqual(mapPrismPatchToSettingsPatch({ auxSplit: 'off' }), { prismAuxSplit: 'off' });
  assert.deepEqual(mapPrismPatchToSettingsPatch({ auxSplit: 'on' }), { prismAuxSplit: 'on' });

  const workDir = mkdtempSync(path.join(tmpdir(), 'ag-aux-split-bundle-'));
  const cachePath = path.join(workDir, '.prism-bundle-cache.json');
  try {
    const ch1 = buildPrismChannel1Expression({ palette: 'obsidian', auxSplit: 'on' }, { cachePath, forceRecompile: true });
    assert.ok(ch1.expression.includes('__agPrismAuxSplit'), 'Channel 1 bundle includes aux-split.js');
    assert.ok(ch1.expression.includes('ag-prism-aux-split-sash'), 'Channel 1 bundle includes aux-split CSS');
    assert.doesNotThrow(() => new vm.Script(ch1.expression));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('dragging Usage Monitor tab to bottom half splits Terminal on top and Usage Monitor on bottom', async () => {
  const env = mountAuxSplitSandbox({ activeTab: 'terminal', mountSlotInitially: true });
  try {
    env.api.sync({ auxSplit: 'on' });

    const umBtn = env.tabRecords.usage.btn;
    // Start pointer down on Usage Monitor tab (header y=20)
    env.fireDocEvent('pointerdown', { target: umBtn, clientX: 900, clientY: 20 });
    // Small horizontal movement stays native reorder — no drop overlay
    env.fireDocEvent('pointermove', { target: umBtn, clientX: 960, clientY: 22 });
    const dropHidden = env.document.getElementById('ag-prism-aux-split-drop');
    assert.equal(dropHidden, null, 'Horizontal drag must not activate split overlay');

    // Drag vertically into bottom half (pane spans y=40..749, bottom half > 394)
    env.fireDocEvent('pointermove', { target: env.bodyEl, clientX: 1000, clientY: 600 });
    const drop = env.document.getElementById('ag-prism-aux-split-drop');
    assert.ok(drop && !drop.hidden, 'Vertical drag into bottom half shows drop preview');
    assert.equal(drop.getAttribute('data-zone'), 'bottom');
    assert.equal(drop.getAttribute('data-valid'), '1');

    // Release to commit split
    env.fireDocEvent('pointerup', { target: env.bodyEl, clientX: 1000, clientY: 600 });
    assert.equal(drop.hidden, true, 'Drop overlay hides on release');

    const st = env.api.getState();
    assert.equal(st.active, true);
    assert.equal(st.sidecarTabId, 'sidecar__usage-monitor/panel__/');
    assert.equal(st.nativeTabId, 'terminal__split-mock-terminal-1');
    assert.equal(st.sidecarPos, 'bottom');

    // Native Terminal stays active in top half (margin-top: 0px)
    assert.equal(env.getCurrentActive(), 'terminal');
    assert.equal(env.bodyEl.getAttribute('data-ag-ss-native'), '1');
    assert.equal(env.bodyEl.style.getPropertyValue('--ag-ss-native-mt'), '0px');
    const slot = env.getSlot();
    assert.equal(slot.getAttribute('data-ag-ss-pinned'), 'bottom');

    // Top + sash (6px) + bottom equals exact shell body height (749 - 40 = 709)
    const nativeH = parseInt(env.bodyEl.style.getPropertyValue('--ag-ss-native-h'), 10);
    const slotH = parseInt(slot.style.getPropertyValue('--ag-ss-slot-h'), 10);
    assert.equal(nativeH + 6 + slotH, 709);
    // Relative slot top matches offset from slotHost (top 0)
    assert.equal(parseFloat(slot.style.getPropertyValue('--ag-ss-slot-top')), 40 + nativeH + 6);
    // Relative slot left matches auxPane.left (849) - slotHost.left (257) = 592
    assert.equal(parseFloat(slot.style.getPropertyValue('--ag-ss-slot-left')), 592);

    // Tab roles stamped cleanly
    assert.equal(env.tabRecords.usage.el.getAttribute('data-ag-ss-tab-role'), 'bottom');
    assert.equal(env.tabRecords.terminal.el.getAttribute('data-ag-ss-tab-role'), 'top');

    // Swap flips Usage Monitor to top and pushes native Terminal down with margin-top
    env.api.swap();
    assert.equal(env.api.getState().sidecarPos, 'top');
    assert.equal(slot.getAttribute('data-ag-ss-pinned'), 'top');
    assert.equal(parseFloat(slot.style.getPropertyValue('--ag-ss-slot-top')), 40);
    assert.equal(parseInt(env.bodyEl.style.getPropertyValue('--ag-ss-native-mt'), 10), parseInt(slot.style.getPropertyValue('--ag-ss-slot-h'), 10) + 6);

    // Sash resize + double-click reset
    env.api.setRatio(0.35);
    assert.equal(env.api.getState().ratio, 0.35);
    const sash = env.document.getElementById('ag-prism-aux-split-sash');
    assert.ok(sash && !sash.hidden);
    assert.equal(Math.round(parseFloat(sash.style.top)), 40 + Math.round((709 - 6) * 0.35));

    // Immediate synthetic click right after pointerup is suppressed cleanly
    const synthEv = env.tabRecords.usage.btn.click();
    assert.equal(synthEv.defaultPrevented, true);
    assert.equal(env.getCurrentActive(), 'terminal');

    // Subsequent click on pinned Usage Monitor tab keeps Terminal mounted and focuses iframe
    await new Promise((r) => setTimeout(r, 350));
    const clickEv = env.tabRecords.usage.btn.click();
    assert.equal(clickEv.defaultPrevented, true);
    assert.equal(env.getCurrentActive(), 'terminal');
    assert.equal(env.wasIframeFocused(), true);

    // Unsplit restores body and slot completely
    env.api.unsplit();
    assert.equal(env.api.getState().active, false);
    assert.equal(env.bodyEl.getAttribute('data-ag-ss-native'), null);
    assert.equal(slot.getAttribute('data-ag-ss-pinned'), null);
    assert.equal(sash.hidden, true);
    assert.equal(env.tabRecords.usage.el.getAttribute('data-ag-ss-tab-role'), null);
    assert.equal(env.document.documentElement.getAttribute('data-ag-ss-active'), null);
  } finally {
    env.api.destroy();
  }
});

test('dragging native Terminal tab to bottom places Usage Monitor on top, and sash drag updates ratio', () => {
  const env = mountAuxSplitSandbox({ activeTab: 'usage', mountSlotInitially: true });
  try {
    env.api.sync({ auxSplit: 'on' });
    const termBtn = env.tabRecords.terminal.btn;
    env.fireDocEvent('pointerdown', { target: termBtn, clientX: 1050, clientY: 20 });
    env.fireDocEvent('pointermove', { target: env.bodyEl, clientX: 1050, clientY: 620 });
    env.fireDocEvent('pointerup', { target: env.bodyEl, clientX: 1050, clientY: 620 });

    const st = env.api.getState();
    assert.equal(st.active, true);
    assert.equal(st.sidecarPos, 'top', 'Dragging native tab to bottom puts sidecar on top');
    assert.equal(env.getCurrentActive(), 'terminal', 'Native Terminal tab is activated');

    // Drag sash vertically to ~0.3
    const sash = env.document.getElementById('ag-prism-aux-split-sash');
    sash.dispatchEvent({ type: 'pointerdown', button: 0, target: sash, clientX: 1000, clientY: 391, preventDefault() {}, stopPropagation() {} });
    assert.equal(env.document.documentElement.getAttribute('data-ag-ss-dragging'), '1');
    env.fireDocEvent('pointermove', { target: env.body, clientX: 1000, clientY: 254 });
    env.fireDocEvent('pointerup', { target: env.body, clientX: 1000, clientY: 254 });
    assert.equal(env.document.documentElement.getAttribute('data-ag-ss-dragging'), null);
    assert.ok(env.api.getState().ratio > 0.25 && env.api.getState().ratio < 0.36);

    // Double-click sash resets to 0.5
    sash.dispatchEvent({ type: 'dblclick', target: sash, preventDefault() {} });
    assert.equal(env.api.getState().ratio, 0.5);

    // Collapse right sidebar -> split visuals suspend without losing state
    env.setAuxSize(0, 757);
    env.api.sync({ auxSplit: 'on' });
    // Trigger immediate layout via setRatio
    env.api.setRatio(0.5);
    assert.equal(env.bodyEl.getAttribute('data-ag-ss-native'), null);
    assert.equal(env.getSlot().getAttribute('data-ag-ss-pinned'), null);
    assert.equal(env.api.getState().active, true, 'Split state preserved while sidebar collapsed');

    // Re-expand -> split resumes
    env.setAuxSize(584, 757);
    env.api.setRatio(0.5);
    assert.equal(env.bodyEl.getAttribute('data-ag-ss-native'), '1');
    assert.equal(env.getSlot().getAttribute('data-ag-ss-pinned'), 'top');
  } finally {
    env.api.destroy();
  }
});

test('warms unmounted sidecar slot on split, handles invalid pairs, and exits cleanly when switching to another sidecar', async () => {
  // 1. Unmounted sidecar slot gets warmed briefly then switches back to native Terminal
  const env = mountAuxSplitSandbox({ activeTab: 'terminal', mountSlotInitially: false });
  try {
    env.api.sync({ auxSplit: 'on' });
    assert.equal(env.getSlot(), null);
    env.api.split({
      sidecarTabId: 'sidecar__usage-monitor/panel__/',
      nativeTabId: 'terminal__split-mock-terminal-1',
      sidecarPos: 'bottom',
    });
    assert.equal(env.tabClicks[0], 'sidecar__usage-monitor/panel__/', 'Clicks sidecar tab to mount persistent slot');
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(env.getSlot(), 'Persistent sidecar slot mounted');
    assert.equal(env.getCurrentActive(), 'terminal', 'Switched back to native Terminal after warming');
    assert.equal(env.getSlot().getAttribute('data-ag-ss-pinned'), 'bottom');
  } finally {
    env.api.destroy();
  }

  // 2. Native-only tab strip shows invalid drop hint and does not activate split
  const envNoSidecar = mountAuxSplitSandbox({ activeTab: 'terminal', terminalOnly: true, mountSlotInitially: false });
  try {
    envNoSidecar.api.sync({ auxSplit: 'on' });
    const termBtn = envNoSidecar.tabRecords.terminal.btn;
    envNoSidecar.fireDocEvent('pointerdown', { target: termBtn, clientX: 900, clientY: 20 });
    envNoSidecar.fireDocEvent('pointermove', { target: envNoSidecar.bodyEl, clientX: 900, clientY: 600 });
    const drop = envNoSidecar.document.getElementById('ag-prism-aux-split-drop');
    assert.ok(drop && !drop.hidden);
    assert.equal(drop.getAttribute('data-valid'), '0');
    envNoSidecar.fireDocEvent('pointerup', { target: envNoSidecar.bodyEl, clientX: 900, clientY: 600 });
    assert.equal(envNoSidecar.api.getState().active, false);
  } finally {
    envNoSidecar.api.destroy();
  }

  // 3. Clicking a different sidecar tab exits split cleanly so user can view it full-height
  const envTwoSc = mountAuxSplitSandbox({ activeTab: 'terminal', secondSidecar: true, mountSlotInitially: true });
  try {
    envTwoSc.api.sync({ auxSplit: 'on' });
    envTwoSc.api.split({
      sidecarTabId: 'sidecar__usage-monitor/panel__/',
      nativeTabId: 'terminal__split-mock-terminal-1',
      sidecarPos: 'bottom',
    });
    assert.equal(envTwoSc.api.getState().active, true);
    envTwoSc.tabRecords.efficiency.btn.click();
    assert.equal(envTwoSc.api.getState().active, false);
    assert.equal(envTwoSc.getCurrentActive(), 'efficiency');
  } finally {
    envTwoSc.api.destroy();
  }
});

test('persists split settings per host scope and supports toggling off and back on', () => {
  const envA = mountAuxSplitSandbox({ host: '127.0.0.1:1001', activeTab: 'terminal', mountSlotInitially: true });
  try {
    envA.api.sync({ auxSplit: 'on' });
    envA.api.split({
      sidecarTabId: 'sidecar__usage-monitor/panel__/',
      nativeTabId: 'terminal__split-mock-terminal-1',
      sidecarPos: 'top',
      ratio: 0.42,
    });
    const saved = JSON.parse(envA.localStorage.getItem(STORAGE_KEY));
    assert.equal(saved['127.0.0.1:1001'].active, true);
    assert.equal(saved['127.0.0.1:1001'].sidecarPos, 'top');
    assert.equal(saved['127.0.0.1:1001'].ratio, 0.42);

    // Toggle off restores layout and removes sash
    envA.api.sync({ auxSplit: 'off' });
    assert.equal(envA.document.documentElement.getAttribute('data-ag-cs-aux-split'), 'off');
    assert.equal(envA.bodyEl.getAttribute('data-ag-ss-native'), null);
    assert.equal(envA.document.getElementById('ag-prism-aux-split-sash'), null);

    // Toggle back on re-enables cleanly
    envA.api.sync({ auxSplit: 'on' });
    assert.equal(envA.document.documentElement.getAttribute('data-ag-cs-aux-split'), 'on');
    assert.equal(envA.api.getDebugState().enabled, true);

    // Escape cancels active tab drag cleanly
    const umBtn = envA.tabRecords.usage.btn;
    envA.fireDocEvent('pointerdown', { target: umBtn, clientX: 900, clientY: 20 });
    envA.fireDocEvent('pointermove', { target: envA.bodyEl, clientX: 900, clientY: 600 });
    assert.equal(envA.document.getElementById('ag-prism-aux-split-drop').hidden, false);
    envA.fireDocEvent('keydown', { key: 'Escape' });
    assert.equal(envA.document.getElementById('ag-prism-aux-split-drop').hidden, true);
    assert.equal(envA.api.getDebugState().draggingTab, false);
  } finally {
    envA.api.destroy();
  }
});
