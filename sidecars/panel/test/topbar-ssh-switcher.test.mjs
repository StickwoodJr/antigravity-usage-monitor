import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_FOLDER_ICON_MASK_URL,
  SSH_BADGE_HOST_ID,
  SSH_MENU_ID,
  TITLEBAR_SSH_SWITCHER_CSS,
  clearBreadcrumbLayoutAttrs,
  computeTopbarTitlebarPlan,
  createTopbarSshSwitcher,
  detectAuxSidebarOpen,
  detectSidebarAndNativeSshVisibility,
  findPrimarySidebarToggle,
  resolveSidebarFolderMaskUrl,
  syncTitlebarBreadcrumbLayout,
  syncTitlebarRightClusterLayout,
} from '../src/components/layout/TopbarSshSwitcher.js';

function createFakeElement(tagName, doc) {
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    ownerDocument: doc,
    parentElement: null,
    children: [],
    style: {},
    textContent: '',
    isConnected: false,
    _rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
    _computedStyle: null,
    get id() {
      return attrs.get('id') || '';
    },
    set id(v) {
      attrs.set('id', String(v || ''));
    },
    get className() {
      return attrs.get('class') || '';
    },
    set className(v) {
      attrs.set('class', String(v || ''));
    },
    get firstChild() {
      return el.children[0] || null;
    },
    get firstElementChild() {
      return el.children[0] || null;
    },
    get nextElementSibling() {
      if (!el.parentElement) return null;
      const idx = el.parentElement.children.indexOf(el);
      return idx >= 0 ? el.parentElement.children[idx + 1] || null : null;
    },
    setAttribute(k, v) {
      attrs.set(String(k), String(v));
    },
    getAttribute(k) {
      return attrs.has(String(k)) ? attrs.get(String(k)) : null;
    },
    hasAttribute(k) {
      return attrs.has(String(k));
    },
    removeAttribute(k) {
      attrs.delete(String(k));
    },
    appendChild(child) {
      if (child.parentElement) child.remove();
      child.parentElement = el;
      el.children.push(child);
      setConnectedSubtree(child, el.isConnected);
      return child;
    },
    insertBefore(child, ref) {
      if (child.parentElement) child.remove();
      child.parentElement = el;
      const idx = ref ? el.children.indexOf(ref) : -1;
      if (idx >= 0) el.children.splice(idx, 0, child);
      else el.children.push(child);
      setConnectedSubtree(child, el.isConnected);
      return child;
    },
    remove() {
      if (!el.parentElement) return;
      const idx = el.parentElement.children.indexOf(el);
      if (idx >= 0) el.parentElement.children.splice(idx, 1);
      el.parentElement = null;
      setConnectedSubtree(el, false);
    },
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    matches(sel) {
      return matchesSimpleSelectorList(el, sel);
    },
    closest(sel) {
      let cur = el;
      while (cur) {
        if (matchesSimpleSelectorList(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(sel) {
      return queryAllSubtree(el, sel)[0] || null;
    },
    querySelectorAll(sel) {
      return queryAllSubtree(el, sel);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const e = { target: el, stopPropagation() {}, preventDefault() {}, ...ev };
      for (const fn of [...(listeners.get(e.type) || [])]) fn(e);
      return true;
    },
    click() {
      el.dispatchEvent({ type: 'click' });
    },
    focus() {
      doc.activeElement = el;
    },
    getBoundingClientRect() {
      return el._rect;
    },
  };
  return el;
}

function setConnectedSubtree(node, connected) {
  node.isConnected = connected;
  for (const c of node.children || []) setConnectedSubtree(c, connected);
}

function matchesSingleSelector(el, sel) {
  const s = sel.trim();
  if (!s) return false;
  if (s.includes(' ')) {
    const parts = s.split(/\s+/).filter(Boolean);
    if (!matchesSingleSelector(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      while (cur && !matchesSingleSelector(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }
  const tagMatch = s.match(/^([a-zA-Z0-9_-]+)/);
  if (tagMatch && el.tagName !== tagMatch[1].toUpperCase()) return false;
  const classes = [...s.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
  if (classes.length) {
    const elClasses = String(el.className || '').split(/\s+/);
    for (const c of classes) {
      if (!elClasses.includes(c)) return false;
    }
  }
  const attrMatches = [...s.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
  for (const m of attrMatches) {
    const k = m[1];
    const v = m[2];
    if (v === undefined) {
      if (!el.hasAttribute(k)) return false;
    } else if (el.getAttribute(k) !== v) {
      return false;
    }
  }
  return true;
}

function matchesSimpleSelectorList(el, sel) {
  return String(sel || '')
    .split(',')
    .some((part) => matchesSingleSelector(el, part));
}

function queryAllSubtree(root, sel) {
  const out = [];
  const walk = (node) => {
    for (const c of node.children || []) {
      if (matchesSimpleSelectorList(c, sel)) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

function createFakeDom() {
  const doc = {
    activeElement: null,
    hasFocus: () => true,
    createElement(tag) {
      return createFakeElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return createFakeElement(tag, doc);
    },
    getElementById(id) {
      const walk = (n) => {
        for (const c of n.children || []) {
          if (c.id === id) return c;
          const found = walk(c);
          if (found) return found;
        }
        return null;
      };
      return walk(doc.documentElement);
    },
    querySelector(sel) {
      return queryAllSubtree(doc.documentElement, sel)[0] || null;
    },
    querySelectorAll(sel) {
      return queryAllSubtree(doc.documentElement, sel);
    },
  };
  doc.documentElement = createFakeElement('html', doc);
  doc.documentElement.isConnected = true;
  doc.body = createFakeElement('body', doc);
  doc.documentElement.appendChild(doc.body);

  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    sshRemote: null,
    getComputedStyle(el) {
      return (
        el._computedStyle || {
          display: el.style.display || 'block',
          visibility: el.style.visibility || 'visible',
          opacity: el.style.opacity || '1',
          overflow: el.style.overflow || '',
          overflowX: el.style.overflowX || el.style.overflow || '',
        }
      );
    },
  };
  return { doc, win };
}

test('detectSidebarAndNativeSshVisibility hides topbar indicator whenever sidebar or native switcher is visible (open, closing animation, peeking, drawer)', () => {
  const { doc, win } = createFakeDom();

  const split = doc.createElement('div');
  split.setAttribute('data-testid', 'sidebar-split');
  const firstPane = doc.createElement('div');
  firstPane.style.width = '260px';
  firstPane.style.overflow = 'hidden';
  firstPane._rect = { left: 0, top: 0, right: 260, bottom: 900, width: 260, height: 900 };

  const peekSurface = doc.createElement('div');
  peekSurface.setAttribute('data-peek-surface', 'closed');

  const nativeSwitcher = doc.createElement('button');
  nativeSwitcher.setAttribute('data-testid', 'ssh-machine-switcher');
  nativeSwitcher._rect = { left: 12, top: 840, right: 248, bottom: 876, width: 236, height: 36 };
  peekSurface.appendChild(nativeSwitcher);
  firstPane.appendChild(peekSurface);
  split.appendChild(firstPane);
  doc.body.appendChild(split);

  const topLeftControls = doc.createElement('div');
  topLeftControls.className = 'absolute left-0 top-0';
  const mainToggle = doc.createElement('button');
  mainToggle.setAttribute('data-testid', 'sidebar-toggle');
  mainToggle.setAttribute('aria-label', 'Toggle Sidebar');
  mainToggle.setAttribute('aria-expanded', 'true');
  topLeftControls.appendChild(mainToggle);
  doc.body.appendChild(topLeftControls);

  // Also add an aux-pane TOC sidebar-toggle with aria-expanded="true" to verify it does NOT confuse detection
  const auxPane = doc.createElement('div');
  auxPane.setAttribute('data-testid', 'aux-pane-split');
  const auxToggle = doc.createElement('button');
  auxToggle.setAttribute('data-testid', 'sidebar-toggle');
  auxToggle.setAttribute('aria-label', 'Toggle sidebar');
  auxToggle.setAttribute('aria-expanded', 'true');
  auxPane.appendChild(auxToggle);
  doc.body.appendChild(auxPane);

  assert.equal(findPrimarySidebarToggle(doc), mainToggle);

  // 1. Sidebar open -> hide topbar indicator
  let vis = detectSidebarAndNativeSshVisibility(doc, win);
  assert.equal(vis.sidebarOpen, true);
  assert.equal(vis.nativeSwitcherVisible, true);
  assert.equal(vis.shouldHideTopbarBadge, true);

  // 2. Sidebar closing animation mid-flight (style.width="0px", visibility transition step-end still "visible", rect still 120px)
  firstPane.style.width = '0px';
  firstPane.style.visibility = 'hidden';
  firstPane._computedStyle = { display: 'flex', visibility: 'visible', overflow: 'hidden' };
  firstPane._rect = { left: 0, top: 0, right: 120, bottom: 900, width: 120, height: 900 };
  mainToggle.setAttribute('aria-expanded', 'false');
  vis = detectSidebarAndNativeSshVisibility(doc, win);
  assert.equal(vis.sidebarOpen, false);
  assert.equal(vis.nativeSwitcherVisible, true);
  assert.equal(vis.shouldHideTopbarBadge, true);

  // 3. Sidebar fully closed (width 0, computed visibility hidden) -> show topbar indicator!
  firstPane._computedStyle = { display: 'flex', visibility: 'hidden', overflow: 'hidden' };
  firstPane._rect = { left: 0, top: 0, right: 0, bottom: 900, width: 0, height: 900 };
  vis = detectSidebarAndNativeSshVisibility(doc, win);
  assert.equal(vis.sidebarOpen, false);
  assert.equal(vis.sidebarPeeking, false);
  assert.equal(vis.nativeSwitcherVisible, false);
  assert.equal(vis.shouldHideTopbarBadge, false);

  // 4. Sidebar peeking open while collapsed -> hide topbar indicator immediately!
  peekSurface.setAttribute('data-peek-surface', 'open');
  vis = detectSidebarAndNativeSshVisibility(doc, win);
  assert.equal(vis.sidebarPeeking, true);
  assert.equal(vis.shouldHideTopbarBadge, true);

  // 5. Peek closed & off-screen -> show topbar indicator again
  peekSurface.setAttribute('data-peek-surface', 'closed');
  nativeSwitcher._rect = { left: -248, top: 840, right: -12, bottom: 876, width: 236, height: 36 };
  vis = detectSidebarAndNativeSshVisibility(doc, win);
  assert.equal(vis.shouldHideTopbarBadge, false);
});

test('createTopbarSshSwitcher mirrors native sidebar switcher UI, invokes openLocalWindow/stopServer, and hides when sidebar opens', async () => {
  const { doc, win } = createFakeDom();
  let openLocalCalls = 0;
  let stopServerCalls = 0;
  win.sshRemote = {
    kind: 'ssh',
    openLocalWindow: async () => {
      openLocalCalls += 1;
    },
    stopServer: async () => {
      stopServerCalls += 1;
    },
  };

  // Closed sidebar DOM
  const split = doc.createElement('div');
  split.setAttribute('data-testid', 'sidebar-split');
  const firstPane = doc.createElement('div');
  firstPane.style.width = '0px';
  firstPane.style.visibility = 'hidden';
  firstPane._rect = { left: 0, top: 0, right: 0, bottom: 900, width: 0, height: 900 };
  split.appendChild(firstPane);
  doc.body.appendChild(split);

  const leftContainer = doc.createElement('div');
  doc.body.appendChild(leftContainer);

  let beforeOpenCalled = 0;
  const switcher = createTopbarSshSwitcher({
    doc,
    win,
    onBeforeOpen: () => {
      beforeOpenCalled += 1;
    },
  });
  switcher.triggerBtn._rect = { left: 120, top: 6, right: 280, bottom: 36, width: 160, height: 30 };

  // Sync with sidebar closed -> visible with native "SSH: antigravity-vm" label
  const r1 = switcher.sync({ hostName: 'antigravity-vm', leftContainer });
  assert.equal(r1.visible, true);
  assert.equal(switcher.hostEl.id, SSH_BADGE_HOST_ID);
  assert.equal(switcher.hostEl.hasAttribute('hidden'), false);
  assert.equal(switcher.triggerBtn.getAttribute('title'), 'SSH: antigravity-vm');
  assert.match(switcher.triggerBtn.className, /\bbg-card\b/);
  assert.match(switcher.triggerBtn.className, /\bborder-border\b/);
  assert.match(switcher.triggerBtn.className, /\brounded-lg\b/);
  assert.equal(switcher.triggerBtn.children[0].children[1].textContent, 'SSH: antigravity-vm');

  // Click trigger -> opens native-parity menu with status, Switch To -> This Computer, Stop SSH Server…
  switcher.triggerBtn.click();
  assert.equal(beforeOpenCalled, 1);
  assert.equal(switcher.isOpen(), true);
  assert.equal(switcher.triggerBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(switcher.menuEl.id, SSH_MENU_ID);
  assert.equal(switcher.menuEl.hasAttribute('hidden'), false);
  assert.match(switcher.menuEl.className, /\bagy-overlay\b/);
  assert.match(switcher.menuEl.className, /\bsurface-glass\b/);
  assert.equal(switcher.thisComputerBtn.hasAttribute('hidden'), false);
  assert.equal(switcher.stopServerBtn.hasAttribute('hidden'), false);

  // Click "This Computer" -> closes menu and invokes window.sshRemote.openLocalWindow()
  switcher.thisComputerBtn.click();
  await Promise.resolve();
  assert.equal(switcher.isOpen(), false);
  assert.equal(openLocalCalls, 1);

  // Reopen and click "Stop SSH Server…" -> closes menu, restores focus, and invokes window.sshRemote.stopServer()
  switcher.triggerBtn.click();
  assert.equal(switcher.isOpen(), true);
  switcher.stopServerBtn.click();
  await Promise.resolve();
  assert.equal(switcher.isOpen(), false);
  assert.equal(stopServerCalls, 1);
  assert.equal(doc.activeElement, switcher.triggerBtn);

  // Open menu again, then open sidebar -> menu closes AND topbar indicator hides immediately
  switcher.triggerBtn.click();
  assert.equal(switcher.isOpen(), true);
  firstPane.style.width = '260px';
  firstPane.style.visibility = 'visible';
  firstPane._rect = { left: 0, top: 0, right: 260, bottom: 900, width: 260, height: 900 };
  const r2 = switcher.sync({ hostName: 'antigravity-vm', leftContainer });
  assert.equal(r2.visible, false);
  assert.equal(switcher.isOpen(), false);
  assert.equal(switcher.hostEl.hasAttribute('hidden'), true);

  switcher.destroy();
  assert.equal(switcher.hostEl.isConnected, false);
  assert.equal(switcher.menuEl.isConnected, false);
});

test('Restored titlebar breadcrumb CSS does not hide project/conversation segments and supports SSH compact/icon modes', () => {
  assert.doesNotMatch(
    TITLEBAR_SSH_SWITCHER_CSS,
    /:not\(#ag-usage-monitor-ssh-badge\)\s*\{\s*display:\s*none/
  );
  const prismCssPath = path.resolve(import.meta.dirname, '..', 'prism', 'style.css');
  const prismCss = fs.readFileSync(prismCssPath, 'utf8');
  assert.doesNotMatch(prismCss, /:not\(#ag-usage-monitor-ssh-badge\)\s*\{\s*display:\s*none/);

  const { doc, win } = createFakeDom();
  const leftContainer = doc.createElement('div');
  doc.body.appendChild(leftContainer);
  const switcher = createTopbarSshSwitcher({ doc, win });

  // Full mode -> "SSH: antigravity-vm"
  switcher.sync({ hostName: 'antigravity-vm', leftContainer, compactMode: 'full' });
  assert.equal(switcher.hostEl.hasAttribute('data-compact'), false);
  assert.equal(switcher.triggerBtn.children[0].children[1].textContent, 'SSH: antigravity-vm');
  assert.equal(switcher.triggerBtn.getAttribute('title'), 'SSH: antigravity-vm');

  // Compact mode -> drops "SSH: " prefix while keeping host name and full title tooltip
  switcher.sync({ hostName: 'antigravity-vm', leftContainer, compactMode: 'compact' });
  assert.equal(switcher.hostEl.getAttribute('data-compact'), 'compact');
  assert.equal(switcher.triggerBtn.children[0].children[1].textContent, 'antigravity-vm');
  assert.equal(switcher.triggerBtn.getAttribute('title'), 'SSH: antigravity-vm');

  // Icon mode -> sets data-compact="icon" and preserves full title/aria-label
  switcher.sync({ hostName: 'antigravity-vm', leftContainer, compactMode: 'icon' });
  assert.equal(switcher.hostEl.getAttribute('data-compact'), 'icon');
  assert.equal(switcher.triggerBtn.getAttribute('title'), 'SSH: antigravity-vm');
  assert.equal(switcher.triggerBtn.getAttribute('aria-label'), 'SSH: antigravity-vm');

  switcher.destroy();
});

test('computeTopbarTitlebarPlan and detectAuxSidebarOpen keep project/conversation readable when right sidebar is open', () => {
  const { doc, win } = createFakeDom();
  assert.equal(detectAuxSidebarOpen(doc, win), false);

  const sash = doc.createElement('div');
  sash.setAttribute('data-testid', 'aux-pane-sash');
  sash._rect = { left: 1095, top: 0, right: 1099, bottom: 1033, width: 4, height: 1033 };
  doc.body.appendChild(sash);
  assert.equal(detectAuxSidebarOpen(doc, win), true);

  const fourSlots = ['gemini_5h', 'gemini_weekly', 'tps', 'context'];

  // 1. Wide desktop with right sidebar closed -> inline breadcrumb, relaxed capsule, full SSH
  const wideClosed = computeTopbarTitlebarPlan({
    titlebarWidth: 1919,
    contentStart: 8,
    rightSiblingsWidth: 36,
    rightPad: 8,
    sshVisible: true,
    hasTwoPartBreadcrumb: true,
    auxOpen: false,
    showMulti: true,
    hasSwarm: true,
    slots: fourSlots,
  });
  assert.equal(wideClosed.stackBreadcrumb, false);
  assert.equal(wideClosed.capsuleDense, false);
  assert.equal(wideClosed.sshCompactMode, 'full');
  assert.ok(wideClosed.capsuleAvailWidth >= 400);

  // 2. 1080p desktop with right sidebar open (~1095px main pane) -> stacks project over title, dense capsule keeps all 4 slots, full SSH
  const aux1080 = computeTopbarTitlebarPlan({
    titlebarWidth: 1095,
    contentStart: 8,
    rightSiblingsWidth: 36,
    rightPad: 8,
    sshVisible: true,
    hasTwoPartBreadcrumb: true,
    auxOpen: true,
    showMulti: true,
    hasSwarm: true,
    slots: fourSlots,
  });
  assert.equal(aux1080.stackBreadcrumb, true);
  assert.equal(aux1080.capsuleDense, true);
  assert.equal(aux1080.sshCompactMode, 'full');
  assert.ok(aux1080.capsuleAvailWidth >= 314, 'All 4 dense slots remain visible at 1095px');

  // 3. Narrower right-sidebar split (~820px main pane) -> stacks breadcrumb, compacts SSH, steps capsule down from wide
  const aux820 = computeTopbarTitlebarPlan({
    titlebarWidth: 820,
    contentStart: 8,
    rightSiblingsWidth: 36,
    rightPad: 8,
    sshVisible: true,
    hasTwoPartBreadcrumb: true,
    auxOpen: true,
    showMulti: true,
    hasSwarm: true,
    slots: fourSlots,
  });
  assert.equal(aux820.stackBreadcrumb, true);
  assert.equal(aux820.capsuleDense, true);
  assert.equal(aux820.sshCompactMode, 'compact');
  assert.ok(aux820.capsuleAvailWidth < 314, 'Capsule steps down to compact to protect title width');

  // 4. Ultra-narrow right-sidebar split (~540px main pane) -> icon SSH + minimal capsule
  const aux540 = computeTopbarTitlebarPlan({
    titlebarWidth: 540,
    contentStart: 8,
    rightSiblingsWidth: 36,
    rightPad: 8,
    sshVisible: true,
    hasTwoPartBreadcrumb: true,
    auxOpen: true,
    showMulti: true,
    hasSwarm: true,
    slots: fourSlots,
  });
  assert.equal(aux540.stackBreadcrumb, true);
  assert.equal(aux540.sshCompactMode, 'icon');
  assert.ok(aux540.capsuleAvailWidth < 196, 'Capsule steps down to minimal at 540px');
});

test('syncTitlebarBreadcrumbLayout annotates flat and wrapped breadcrumbs non-destructively without reparenting nodes', () => {
  const { doc } = createFakeDom();

  // Case A: flat siblings inside leftContainer alongside SSH switcher -> stacked-grid
  const titlebar = doc.createElement('div');
  const left = doc.createElement('div');
  const sshHost = doc.createElement('div');
  sshHost.id = SSH_BADGE_HOST_ID;
  const proj = doc.createElement('button');
  proj.setAttribute('data-testid', 'breadcrumb-segment');
  proj.textContent = 'Usage Monitor';
  const sep = doc.createElement('span');
  sep.textContent = '/';
  const conv = doc.createElement('button');
  conv.setAttribute('data-testid', 'breadcrumb-segment');
  conv.textContent = 'SSH Top Bar Indicator Styling';
  left.appendChild(sshHost);
  left.appendChild(proj);
  left.appendChild(sep);
  left.appendChild(conv);
  titlebar.appendChild(left);
  doc.body.appendChild(titlebar);

  const resGrid = syncTitlebarBreadcrumbLayout({
    titlebar,
    leftContainer: left,
    sshHostEl: sshHost,
    sshVisible: true,
    stacked: true,
  });
  assert.equal(resGrid.mode, 'stacked-grid');
  assert.equal(left.getAttribute('data-ag-bc-layout'), 'stacked-grid');
  assert.equal(left.getAttribute('data-ag-bc-has-ssh'), '1');
  assert.equal(proj.getAttribute('data-ag-bc-role'), 'project');
  assert.equal(sep.getAttribute('data-ag-bc-role'), 'sep');
  assert.equal(conv.getAttribute('data-ag-bc-role'), 'title');
  assert.equal(proj.getAttribute('title'), 'Usage Monitor');
  assert.equal(conv.getAttribute('title'), 'SSH Top Bar Indicator Styling');
  // Verify zero DOM reparenting
  assert.equal(proj.parentElement, left);
  assert.equal(conv.parentElement, left);

  // Switch back to inline
  const resInline = syncTitlebarBreadcrumbLayout({
    titlebar,
    leftContainer: left,
    sshHostEl: sshHost,
    sshVisible: true,
    stacked: false,
  });
  assert.equal(resInline.mode, 'inline');
  assert.equal(left.getAttribute('data-ag-bc-layout'), 'inline');

  // Case B: dedicated <nav> wrapper containing wrapped [segment, sep] items -> stacked-col
  const tb2 = doc.createElement('div');
  const left2 = doc.createElement('div');
  const sshHost2 = doc.createElement('div');
  sshHost2.id = SSH_BADGE_HOST_ID;
  const nav = doc.createElement('nav');
  const projWrap = doc.createElement('div');
  const proj2 = doc.createElement('button');
  proj2.setAttribute('data-testid', 'breadcrumb-segment');
  proj2.textContent = 'Usage Monitor';
  const sep2 = doc.createElement('span');
  sep2.textContent = '/';
  projWrap.appendChild(proj2);
  projWrap.appendChild(sep2);
  const convWrap = doc.createElement('div');
  const conv2 = doc.createElement('button');
  conv2.setAttribute('data-testid', 'breadcrumb-segment');
  conv2.textContent = 'Long Conversation Title';
  convWrap.appendChild(conv2);
  nav.appendChild(projWrap);
  nav.appendChild(convWrap);
  left2.appendChild(sshHost2);
  left2.appendChild(nav);
  tb2.appendChild(left2);
  doc.body.appendChild(tb2);

  const resCol = syncTitlebarBreadcrumbLayout({
    titlebar: tb2,
    leftContainer: left2,
    sshHostEl: sshHost2,
    sshVisible: true,
    stacked: true,
  });
  assert.equal(resCol.mode, 'stacked-col');
  assert.equal(nav.getAttribute('data-ag-bc-layout'), 'stacked-col');
  assert.equal(projWrap.getAttribute('data-ag-bc-role'), 'project');
  assert.equal(sep2.getAttribute('data-ag-bc-role'), 'sep');
  assert.equal(convWrap.getAttribute('data-ag-bc-role'), 'title');

  clearBreadcrumbLayoutAttrs(tb2);
  assert.equal(nav.hasAttribute('data-ag-bc-layout'), false);
  assert.equal(projWrap.hasAttribute('data-ag-bc-role'), false);
  assert.equal(sep2.hasAttribute('data-ag-bc-role'), false);
  assert.equal(proj2.hasAttribute('data-ag-bc-seg'), false);
  assert.equal(conv2.hasAttribute('data-ag-bc-seg'), false);
});

test('Topbar breadcrumb folder icon mirrors sidebar project icon with Material fallback and right-cluster layout normalizes icon buttons only', () => {
  const { doc } = createFakeDom();

  // Sidebar project headers: one matching "Usage Monitor" with a custom folder SVG path
  const otherHdr = doc.createElement('button');
  otherHdr.setAttribute('data-testid', 'project-header');
  otherHdr.textContent = 'Other Repo';
  const otherIconWrap = doc.createElement('span');
  otherIconWrap.setAttribute('data-testid', 'project-header-icon');
  const otherSvg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  otherSvg.setAttribute('viewBox', '0 0 24 24');
  const otherPath = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
  otherPath.setAttribute('d', 'M1 1h22v22H1z');
  otherSvg.appendChild(otherPath);
  otherIconWrap.appendChild(otherSvg);
  otherHdr.appendChild(otherIconWrap);
  doc.body.appendChild(otherHdr);

  const umHdr = doc.createElement('button');
  umHdr.setAttribute('data-testid', 'project-header');
  umHdr.textContent = 'Usage Monitor';
  const umIconWrap = doc.createElement('span');
  umIconWrap.setAttribute('data-testid', 'project-header-icon');
  const umSvg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  umSvg.setAttribute('viewBox', '0 -960 960 960');
  const umPath = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
  umPath.setAttribute('d', 'M160-160h640v-480H480l-80-80H160v560Z');
  umSvg.appendChild(umPath);
  umIconWrap.appendChild(umSvg);
  umHdr.appendChild(umIconWrap);
  doc.body.appendChild(umHdr);

  const maskUrl = resolveSidebarFolderMaskUrl(doc, 'Usage Monitor');
  assert.match(maskUrl, /^url\("data:image\/svg\+xml,/);
  assert.match(decodeURIComponent(maskUrl), /M160-160h640v-480H480l-80-80H160v560Z/);
  assert.match(DEFAULT_FOLDER_ICON_MASK_URL, /^url\("data:image\/svg\+xml,/);

  // Titlebar with stacked breadcrumb + right cluster (capsule + wrapped icon buttons + text button)
  const titlebar = doc.createElement('div');
  const left = doc.createElement('div');
  const proj = doc.createElement('button');
  proj.setAttribute('data-testid', 'breadcrumb-segment');
  proj.textContent = 'Usage Monitor';
  const sep = doc.createElement('span');
  sep.textContent = '/';
  const conv = doc.createElement('button');
  conv.setAttribute('data-testid', 'breadcrumb-segment');
  conv.textContent = 'Top Bar Pixel Spacing';
  left.appendChild(proj);
  left.appendChild(sep);
  left.appendChild(conv);

  const rightGroup = doc.createElement('div');
  rightGroup.className = 'shrink-0 flex items-center';
  const capsuleHost = doc.createElement('div');
  capsuleHost.id = 'ag-usage-monitor-capsule';
  const iconWrap = doc.createElement('div');
  const moreBtn = doc.createElement('button');
  moreBtn.appendChild(doc.createElementNS('http://www.w3.org/2000/svg', 'svg'));
  const overviewBtn = doc.createElement('button');
  overviewBtn.appendChild(doc.createElementNS('http://www.w3.org/2000/svg', 'svg'));
  iconWrap.appendChild(moreBtn);
  iconWrap.appendChild(overviewBtn);
  const textBtn = doc.createElement('button');
  textBtn.textContent = 'Open IDE';
  textBtn.appendChild(doc.createElementNS('http://www.w3.org/2000/svg', 'svg'));
  rightGroup.appendChild(capsuleHost);
  rightGroup.appendChild(iconWrap);
  rightGroup.appendChild(textBtn);

  titlebar.appendChild(left);
  titlebar.appendChild(rightGroup);
  doc.body.appendChild(titlebar);

  syncTitlebarBreadcrumbLayout({ titlebar, leftContainer: left, stacked: true });
  assert.equal(proj.getAttribute('data-ag-bc-seg'), 'project');
  assert.equal(conv.getAttribute('data-ag-bc-seg'), 'title');
  assert.equal(proj.style['--ag-bc-folder-mask'], maskUrl);

  const rightRes = syncTitlebarRightClusterLayout({ titlebar, rightGroup, capsuleHostEl: capsuleHost });
  assert.equal(rightRes.iconButtonCount, 2);
  assert.equal(rightGroup.getAttribute('data-ag-tb-right'), '1');
  assert.equal(iconWrap.getAttribute('data-ag-tb-icon-group'), '1');
  assert.equal(moreBtn.getAttribute('data-ag-tb-icon-btn'), '1');
  assert.equal(overviewBtn.getAttribute('data-ag-tb-icon-btn'), '1');
  assert.equal(textBtn.hasAttribute('data-ag-tb-icon-btn'), false, 'Text button must not be forced to 28x28 icon sizing');

  // Breadcrumb-only cleanup preserves right cluster; full cleanup removes both
  clearBreadcrumbLayoutAttrs(titlebar);
  assert.equal(rightGroup.getAttribute('data-ag-tb-right'), '1');
  assert.equal(proj.hasAttribute('data-ag-bc-seg'), false);
  clearBreadcrumbLayoutAttrs(titlebar, { includeRightCluster: true });
  assert.equal(rightGroup.hasAttribute('data-ag-tb-right'), false);
  assert.equal(moreBtn.hasAttribute('data-ag-tb-icon-btn'), false);

  // Verify compiled overlay CSS and titlebar CSS enforce symmetric pixel spacing and folder mask
  assert.match(TITLEBAR_SSH_SWITCHER_CSS, /\[data-ag-bc-layout="inline"\] > \[data-ag-bc-role="project"\].*max-width:\s*none\s*!important/);
  assert.match(TITLEBAR_SSH_SWITCHER_CSS, /\[data-ag-bc-seg="project"\]:not\(:has\(svg\)\)::before/);
  assert.match(TITLEBAR_SSH_SWITCHER_CSS, /\[data-ag-tb-right="1"\].*gap:\s*4px/s);
  assert.match(TITLEBAR_SSH_SWITCHER_CSS, /\[data-ag-tb-icon-btn="1"\].*width:\s*28px.*height:\s*28px/s);
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(stylesCss, /:host\(\.wm-capsule-host\)\s*\{[^}]*gap:\s*2px;/s);
  assert.match(stylesCss, /:host\(\.wm-capsule-host\[data-dock="flow"\]\)\s*\{[^}]*margin-right:\s*0;/s);
  assert.match(stylesCss, /:host\(\.wm-capsule-host\[data-dense="1"\]\)\s*\.wm-swarm-btn\s*\{[^}]*width:\s*28px;/s);
  assert.match(stylesCss, /\.wm-seg-quota\s*\{[^}]*gap:\s*4px;[^}]*width:\s*auto;[^}]*min-width:\s*0;[^}]*padding:\s*0;/s);
});
