/* Licensed under GPL-3.0-only for antigravity-usage-monitor. */
// Obsidian Prism — Right Sidebar Drag-to-Split (aux-split.js)
// Allows dragging a right-sidebar tab vertically into the top or bottom half of the
// auxiliary panel to split a sidecar view (e.g. Usage Monitor / Usage Efficiency / plugin tab)
// alongside a native tab (e.g. Terminal, Review, File) using Antigravity's persistent
// [data-testid="sidecar-iframe-slot"] without reparenting React DOM nodes or duplicating iframes.

(function (root) {
  'use strict';

  const G = root || (typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : null);
  if (!G) return;

  try { G.__agPrismAuxSplit?.destroy?.(); } catch {}

  const STORAGE_KEY = 'ag-prism:aux-split.v1';
  const SASH_ID = 'ag-prism-aux-split-sash';
  const DROP_ID = 'ag-prism-aux-split-drop';
  const SASH_H = 6;
  const MIN_PANE_PX = 120;
  const DEFAULT_RATIO = 0.5;
  const DRAG_VERTICAL_MIN_PX = 16;
  const DRAG_HEADER_MARGIN_PX = 8;
  const MOUNT_POLL_MS = 30;
  const MOUNT_WAIT_MAX_MS = 1800;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const docOf = () => G.document || (typeof document !== 'undefined' ? document : null);
  const winOf = () => (G.window && typeof G.window === 'object' ? G.window : G);
  const locOf = () => G.location || (typeof location !== 'undefined' ? location : null);
  const lsOf = () => {
    try { return G.localStorage || (typeof localStorage !== 'undefined' ? localStorage : null); } catch { return null; }
  };

  let enabled = false;
  let destroyed = false;
  let allowInternalTabClick = false;
  let suppressClickUntil = 0;
  let listenersBound = false;
  let pendingWarmToken = 0;
  let warmTimerId = 0;
  let layoutRafId = 0;
  let resizeTimerId = 0;
  let docObserver = null;
  let slotObserver = null;
  let resizeObserver = null;
  let observedTargets = [];
  let observedSlotEl = null;

  // Cached DOM references created by this module (data-ag-owned="1")
  let sashEl = null;
  let dropEl = null;
  let dropZoneEl = null;
  let dropBadgeEl = null;

  // Last nodes stamped with attributes/vars so we clean up cleanly
  let stampedBodyEl = null;
  let stampedSlotEl = null;
  let stampedTabEls = [];
  let lastAppliedSig = '';
  let lastLayoutApplied = false;
  let lastNativeH = -1;

  // Active drag state
  let tabDrag = null;  // { tabId, label, isSidecar, startX, startY, active, canDrop, dropZone, pairTabId, pairLabel }
  let sashDrag = null; // { startY, bodyTop, availH, startRatio, currentRatio }

  // Persistent state (scoped per host/origin in localStorage)
  let state = {
    active: false,
    sidecarTabId: '',
    nativeTabId: '',
    sidecarPos: 'bottom', // 'top' | 'bottom'
    ratio: DEFAULT_RATIO, // fraction allocated to the TOP pane
  };

  const clampRatio = (r, availH = 0) => {
    const num = Number(r);
    let val = Number.isFinite(num) ? num : DEFAULT_RATIO;
    const innerH = availH > SASH_H ? availH - SASH_H : 0;
    const minFrac = innerH > MIN_PANE_PX * 2 ? Math.max(0.18, MIN_PANE_PX / innerH) : 0.2;
    const maxFrac = 1 - minFrac;
    if (val < minFrac) val = minFrac;
    if (val > maxFrac) val = maxFrac;
    return Math.round(val * 1000) / 1000;
  };

  const getScopeKey = () => {
    const loc = locOf();
    const h = String(loc?.host || loc?.origin || '').trim();
    return h || 'default';
  };

  const readStoreRoot = () => {
    const ls = lsOf();
    if (!ls || typeof ls.getItem !== 'function') return {};
    try {
      const raw = ls.getItem(STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };

  const loadState = () => {
    const rootObj = readStoreRoot();
    const scope = rootObj[getScopeKey()];
    if (!scope || typeof scope !== 'object') {
      state = { active: false, sidecarTabId: '', nativeTabId: '', sidecarPos: 'bottom', ratio: DEFAULT_RATIO };
      return state;
    }
    state = {
      active: scope.active === true && Boolean(scope.sidecarTabId),
      sidecarTabId: String(scope.sidecarTabId || '').trim(),
      nativeTabId: String(scope.nativeTabId || '').trim(),
      sidecarPos: scope.sidecarPos === 'top' ? 'top' : 'bottom',
      ratio: clampRatio(scope.ratio),
    };
    return state;
  };

  const saveState = () => {
    const ls = lsOf();
    if (!ls || typeof ls.setItem !== 'function') return;
    try {
      const rootObj = readStoreRoot();
      rootObj[getScopeKey()] = {
        active: Boolean(state.active && state.sidecarTabId),
        sidecarTabId: String(state.sidecarTabId || ''),
        nativeTabId: String(state.nativeTabId || ''),
        sidecarPos: state.sidecarPos === 'top' ? 'top' : 'bottom',
        ratio: clampRatio(state.ratio),
      };
      ls.setItem(STORAGE_KEY, JSON.stringify(rootObj));
    } catch {}
  };

  const isOwnNode = (el) => {
    if (!el) return false;
    if (el === sashEl || el === dropEl) return true;
    try {
      if (el.getAttribute?.('data-ag-owned') === '1') return true;
      if (el.closest?.(`#${SASH_ID}, #${DROP_ID}`)) return true;
    } catch {}
    return false;
  };

  const makeSvgIcon = (kind) => {
    const D = docOf();
    if (!D || typeof D.createElementNS !== 'function') return null;
    const svg = D.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const addPath = (d) => {
      const p = D.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    };
    if (kind === 'swap') {
      addPath('M5 3v10');
      addPath('M2.5 5.5 5 3l2.5 2.5');
      addPath('M11 13V3');
      addPath('M8.5 10.5 11 13l2.5-2.5');
    } else if (kind === 'close') {
      addPath('M4 4l8 8');
      addPath('M12 4l-8 8');
    }
    return svg;
  };

  const parseSidecarTabId = (tabId) => {
    const id = String(tabId || '');
    if (!id.startsWith('sidecar__')) return null;
    const rest = id.slice('sidecar__'.length);
    const sep = rest.indexOf('__');
    if (sep < 0) return { sidecarId: rest, path: '/' };
    return { sidecarId: rest.slice(0, sep), path: rest.slice(sep + 2) || '/' };
  };

  const getTabFiberContent = (tabEl) => {
    try {
      if (!tabEl) return null;
      const fk = Object.keys(tabEl).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      let f = fk ? tabEl[fk] : null;
      for (let i = 0; i < 6 && f; i += 1, f = f.return) {
        const mp = f.memoizedProps;
        if (mp && mp.tab && mp.tab.content) return mp.tab;
      }
    } catch {}
    return null;
  };

  const isTabActiveEl = (tabEl) => {
    if (!tabEl) return false;
    try {
      if (tabEl.getAttribute?.('aria-selected') === 'true') return true;
      if (tabEl.getAttribute?.('data-active') === 'true') return true;
      if (tabEl.classList?.contains?.('bg-secondary')) return true;
      const cls = String(tabEl.className || '');
      if (/\bbg-secondary\b/.test(cls)) return true;
    } catch {}
    return false;
  };

  const getAuxRefs = () => {
    const D = docOf();
    if (!D || typeof D.querySelector !== 'function') return null;
    const split = D.querySelector('[data-testid="aux-pane-split"]');
    if (!split) return null;
    const auxPane = split.lastElementChild || split.children?.[split.children.length - 1] || null;
    if (!auxPane || auxPane === split.firstElementChild) return null;
    const scroller = auxPane.querySelector?.('[data-testid="side-panel-tab-strip-scroller"]') || null;
    if (!scroller) return null;
    const header = scroller.parentElement || null;
    const body = header?.nextElementSibling || null;
    const shell = header?.parentElement || null;
    if (!header || !body || !shell) return null;
    return { split, auxPane, scroller, header, body, shell };
  };

  const listAuxTabs = (refs) => {
    if (!refs?.scroller?.querySelectorAll) return [];
    const nodes = Array.from(refs.scroller.querySelectorAll('.agy-aux-tab'));
    const out = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (!el || isOwnNode(el)) continue;
      const btn = el.querySelector?.('button[data-tab-id]') || el.querySelector?.('button') || null;
      let id = btn?.getAttribute?.('data-tab-id') || el.getAttribute?.('data-tab-id') || '';
      const fiberTab = !id ? getTabFiberContent(el) : null;
      if (!id && fiberTab?.id) id = String(fiberTab.id);
      if (!id) continue;
      const isSidecar = id.startsWith('sidecar__') || fiberTab?.content?.type === 'sidecarView';
      const label = String(btn?.getAttribute?.('title') || el.getAttribute?.('title') || el.textContent || id)
        .replace(/\s+/g, ' ')
        .trim();
      out.push({
        id,
        el,
        btn,
        isSidecar,
        isActive: isTabActiveEl(el),
        label: label || id,
        meta: parseSidecarTabId(id),
      });
    }
    return out;
  };

  const rectVisible = (r) => Boolean(r && r.width >= 40 && r.height >= 160);

  const findSidecarSlots = () => {
    const D = docOf();
    if (!D || typeof D.querySelectorAll !== 'function') return [];
    return Array.from(D.querySelectorAll('[data-testid="sidecar-iframe-slot"]'));
  };

  const iframeMatchesSidecarTab = (iframe, tabInfo) => {
    if (!iframe || !tabInfo) return false;
    const src = String(iframe.getAttribute?.('src') || '');
    const title = String(iframe.getAttribute?.('title') || '').trim().toLowerCase();
    const label = String(tabInfo.label || '').trim().toLowerCase();
    const meta = tabInfo.meta || parseSidecarTabId(tabInfo.id);
    if (meta?.path && src) {
      try {
        const u = new URL(src, 'http://127.0.0.1');
        const targetPath = meta.path.startsWith('/') ? meta.path : '/' + meta.path;
        const norm = (p) => (String(p || '/').replace(/\/+$/, '') || '/');
        if (norm(u.pathname) === norm(targetPath)) {
          if (!title || !label || title === label || title.includes(label) || label.includes(title)) {
            return true;
          }
          // Same path and sidecarId hint in src
          if (meta.sidecarId && src.toLowerCase().includes(meta.sidecarId.toLowerCase().split('/')[0])) {
            return true;
          }
          return true;
        }
        return false;
      } catch {}
    }
    if (title && label && (title === label || title.includes(label) || label.includes(title))) {
      return true;
    }
    return false;
  };

  const findMatchingSidecarSlot = (tabInfo) => {
    const slots = findSidecarSlots();
    if (slots.length === 0) return null;
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      const iframe = slot.querySelector?.('iframe[data-testid="sidecar-iframe"], iframe') || null;
      if (iframe && iframeMatchesSidecarTab(iframe, tabInfo)) return slot;
    }
    // If only one persistent slot exists and we couldn't definitively rule it out by URL path,
    // allow matching when its iframe has no competing path or tabInfo lacks a parsed path.
    if (slots.length === 1) {
      const iframe = slots[0].querySelector?.('iframe[data-testid="sidecar-iframe"], iframe') || null;
      if (!iframe) return slots[0];
      const meta = tabInfo?.meta || parseSidecarTabId(tabInfo?.id);
      if (!meta?.path) return slots[0];
      const src = String(iframe.getAttribute?.('src') || '');
      if (!src) return slots[0];
    }
    return null;
  };

  const triggerTabClick = (tabInfo) => {
    if (!tabInfo) return false;
    const target = tabInfo.btn || tabInfo.el;
    if (!target) return false;
    allowInternalTabClick = true;
    try {
      if (typeof target.click === 'function') {
        target.click();
        return true;
      }
      if (typeof target.dispatchEvent === 'function') {
        target.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
        return true;
      }
    } catch {} finally {
      allowInternalTabClick = false;
    }
    return false;
  };

  const clearPendingWarm = () => {
    pendingWarmToken += 1;
    if (warmTimerId) {
      try { clearTimeout(warmTimerId); } catch {}
      warmTimerId = 0;
    }
  };

  const setHtmlAttr = (name, val) => {
    const html = docOf()?.documentElement;
    if (!html) return;
    if (val === null || val === undefined || val === '') {
      if (html.hasAttribute?.(name)) html.removeAttribute(name);
    } else if (html.getAttribute?.(name) !== String(val)) {
      html.setAttribute(name, String(val));
    }
  };

  const setStyleVar = (el, name, val) => {
    if (!el?.style) return;
    if (el.style.getPropertyValue?.(name) !== val) {
      el.style.setProperty(name, val);
    }
  };

  const clearStyleVar = (el, name) => {
    try { el?.style?.removeProperty?.(name); } catch {}
  };

  const clearStampedTabRoles = () => {
    for (let i = 0; i < stampedTabEls.length; i += 1) {
      try { stampedTabEls[i]?.removeAttribute?.('data-ag-ss-tab-role'); } catch {}
    }
    stampedTabEls = [];
  };

  const dispatchWindowResize = () => {
    if (resizeTimerId) return;
    const schedule = (fn) => {
      try { return setTimeout(fn, 16); } catch { return 0; }
    };
    resizeTimerId = schedule(() => {
      resizeTimerId = 0;
      try {
        const W = winOf();
        if (W && typeof W.dispatchEvent === 'function' && typeof W.Event === 'function') {
          W.dispatchEvent(new W.Event('resize'));
        }
      } catch {}
    });
  };

  const hideSplitVisuals = ({ keepState = true } = {}) => {
    if (stampedBodyEl) {
      try { stampedBodyEl.removeAttribute('data-ag-ss-native'); } catch {}
      clearStyleVar(stampedBodyEl, '--ag-ss-native-h');
      clearStyleVar(stampedBodyEl, '--ag-ss-native-mt');
      stampedBodyEl = null;
    }
    if (stampedSlotEl) {
      try { stampedSlotEl.removeAttribute('data-ag-ss-pinned'); } catch {}
      clearStyleVar(stampedSlotEl, '--ag-ss-slot-left');
      clearStyleVar(stampedSlotEl, '--ag-ss-slot-top');
      clearStyleVar(stampedSlotEl, '--ag-ss-slot-w');
      clearStyleVar(stampedSlotEl, '--ag-ss-slot-h');
      stampedSlotEl = null;
    }
    if (sashEl) {
      sashEl.hidden = true;
      sashEl.setAttribute('data-visible', '0');
    }
    clearStampedTabRoles();
    setHtmlAttr('data-ag-ss-active', null);
    if (lastLayoutApplied) {
      lastLayoutApplied = false;
      lastAppliedSig = '';
      lastNativeH = -1;
      dispatchWindowResize();
    }
    if (!keepState) {
      state.active = false;
      state.sidecarTabId = '';
      state.nativeTabId = '';
      saveState();
    }
  };

  const ensureSashMounted = () => {
    const D = docOf();
    if (!D?.body) return null;
    if (sashEl && sashEl.isConnected !== false) return sashEl;
    const existing = D.getElementById?.(SASH_ID);
    if (existing) {
      sashEl = existing;
      return sashEl;
    }
    const sash = D.createElement('div');
    sash.id = SASH_ID;
    sash.className = 'ag-ss-sash';
    sash.hidden = true;
    sash.setAttribute('data-ag-owned', '1');
    sash.setAttribute('data-visible', '0');
    sash.setAttribute('role', 'separator');
    sash.setAttribute('aria-orientation', 'horizontal');
    sash.setAttribute('aria-label', 'Resize split sidebar');
    sash.setAttribute('title', 'Drag to resize (double-click to reset 50/50)');

    const bar = D.createElement('div');
    bar.className = 'ag-ss-sash-line';
    sash.appendChild(bar);

    const tools = D.createElement('div');
    tools.className = 'ag-ss-sash-tools';

    const swapBtn = D.createElement('button');
    swapBtn.type = 'button';
    swapBtn.className = 'ag-ss-sash-btn ag-ss-swap-btn';
    swapBtn.setAttribute('data-ag-owned', '1');
    swapBtn.setAttribute('aria-label', 'Swap top and bottom panes');
    swapBtn.setAttribute('title', 'Swap top and bottom panes');
    const swapIcon = makeSvgIcon('swap');
    if (swapIcon) swapBtn.appendChild(swapIcon);
    swapBtn.addEventListener('pointerdown', (ev) => { ev.stopPropagation?.(); });
    swapBtn.addEventListener('click', (ev) => {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      swap();
    });

    const closeBtn = D.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ag-ss-sash-btn ag-ss-close-btn';
    closeBtn.setAttribute('data-ag-owned', '1');
    closeBtn.setAttribute('aria-label', 'Close split view');
    closeBtn.setAttribute('title', 'Close split view');
    const closeIcon = makeSvgIcon('close');
    if (closeIcon) closeBtn.appendChild(closeIcon);
    closeBtn.addEventListener('pointerdown', (ev) => { ev.stopPropagation?.(); });
    closeBtn.addEventListener('click', (ev) => {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      unsplit();
    });

    tools.appendChild(swapBtn);
    tools.appendChild(closeBtn);
    sash.appendChild(tools);

    sash.addEventListener('pointerdown', onSashPointerDown);
    sash.addEventListener('dblclick', (ev) => {
      if (ev.target?.closest?.('.ag-ss-sash-btn')) return;
      ev.preventDefault?.();
      setRatio(DEFAULT_RATIO);
    });

    D.body.appendChild(sash);
    sashEl = sash;
    return sashEl;
  };

  const ensureDropOverlayMounted = () => {
    const D = docOf();
    if (!D?.body) return null;
    if (dropEl && dropEl.isConnected !== false) return dropEl;
    const existing = D.getElementById?.(DROP_ID);
    if (existing) {
      dropEl = existing;
      dropZoneEl = existing.querySelector?.('.ag-ss-drop-zone') || null;
      dropBadgeEl = existing.querySelector?.('.ag-ss-drop-badge') || null;
      return dropEl;
    }
    const overlay = D.createElement('div');
    overlay.id = DROP_ID;
    overlay.className = 'ag-ss-drop';
    overlay.hidden = true;
    overlay.setAttribute('data-ag-owned', '1');
    overlay.setAttribute('aria-hidden', 'true');

    const zone = D.createElement('div');
    zone.className = 'ag-ss-drop-zone';
    const badge = D.createElement('span');
    badge.className = 'ag-ss-drop-badge';
    zone.appendChild(badge);
    overlay.appendChild(zone);

    D.body.appendChild(overlay);
    dropEl = overlay;
    dropZoneEl = zone;
    dropBadgeEl = badge;
    return dropEl;
  };

  const hideDropOverlay = () => {
    if (dropEl) {
      dropEl.hidden = true;
      dropEl.removeAttribute('data-zone');
      dropEl.removeAttribute('data-valid');
    }
    setHtmlAttr('data-ag-ss-tab-dragging', null);
  };

  const showDropOverlay = (auxRect, headerBottom, zone, canDrop, message) => {
    const overlay = ensureDropOverlayMounted();
    if (!overlay || !dropZoneEl || !dropBadgeEl) return;
    const paneTop = Math.round(headerBottom);
    const paneH = Math.max(0, Math.round(auxRect.bottom - headerBottom));
    const halfH = Math.round(paneH / 2);
    const zTop = zone === 'top' ? paneTop : paneTop + halfH;
    const zH = zone === 'top' ? halfH : paneH - halfH;

    overlay.hidden = false;
    overlay.setAttribute('data-zone', zone);
    overlay.setAttribute('data-valid', canDrop ? '1' : '0');
    overlay.style.left = `${auxRect.left}px`;
    overlay.style.top = `${paneTop}px`;
    overlay.style.width = `${auxRect.width}px`;
    overlay.style.height = `${paneH}px`;

    dropZoneEl.style.top = `${zTop - paneTop + 6}px`;
    dropZoneEl.style.height = `${Math.max(40, zH - 12)}px`;
    dropBadgeEl.textContent = message;
    setHtmlAttr('data-ag-ss-tab-dragging', '1');
  };

  const updateObservedTargets = (refs, slotEl) => {
    if (typeof ResizeObserver === 'function') {
      if (!resizeObserver) {
        resizeObserver = new ResizeObserver(() => scheduleLayout());
      }
      const next = [refs?.auxPane, refs?.shell, refs?.header, slotEl?.offsetParent].filter(Boolean);
      const changed = next.length !== observedTargets.length || next.some((t, i) => t !== observedTargets[i]);
      if (changed) {
        try { resizeObserver.disconnect(); } catch {}
        observedTargets = next;
        for (let i = 0; i < next.length; i += 1) {
          try { resizeObserver.observe(next[i]); } catch {}
        }
      }
    }
    if (slotEl !== observedSlotEl) {
      try { slotObserver?.disconnect?.(); } catch {}
      slotObserver = null;
      observedSlotEl = slotEl || null;
      if (slotEl && typeof MutationObserver === 'function') {
        slotObserver = new MutationObserver(() => {
          if (destroyed || !enabled || !state.active) return;
          if (stampedSlotEl && stampedSlotEl === slotEl && slotEl.getAttribute('data-ag-ss-pinned') !== state.sidecarPos) {
            scheduleLayout();
          }
        });
        try {
          slotObserver.observe(slotEl, { attributes: true, attributeFilter: ['data-ag-ss-pinned'] });
        } catch {}
      }
    }
  };

  const layoutNow = () => {
    layoutRafId = 0;
    if (destroyed || !enabled || !state.active || !state.sidecarTabId) {
      hideSplitVisuals({ keepState: true });
      return false;
    }
    const refs = getAuxRefs();
    if (!refs) {
      hideSplitVisuals({ keepState: true });
      return false;
    }
    const auxRect = refs.auxPane.getBoundingClientRect?.();
    const headerRect = refs.header.getBoundingClientRect?.();
    const shellRect = refs.shell.getBoundingClientRect?.();
    const bodyRect = refs.body.getBoundingClientRect?.();
    if (!rectVisible(auxRect) || !headerRect || !shellRect || !bodyRect || bodyRect.width < 40) {
      hideSplitVisuals({ keepState: true });
      return false;
    }

    const tabs = listAuxTabs(refs);
    const sidecarTab = tabs.find((t) => t.id === state.sidecarTabId && t.isSidecar) || null;
    if (!sidecarTab) {
      hideSplitVisuals({ keepState: true });
      return false;
    }
    const nativeTabs = tabs.filter((t) => !t.isSidecar);
    if (nativeTabs.length === 0) {
      hideSplitVisuals({ keepState: true });
      return false;
    }

    // Track active native tab cleanly; if Antigravity switched onto the pinned sidecar tab while
    // split is active (e.g. from external action), keep native tab visible inside the native half.
    const activeNative = nativeTabs.find((t) => t.isActive) || null;
    let nativeTab = activeNative || nativeTabs.find((t) => t.id === state.nativeTabId) || nativeTabs[0];
    if (activeNative && activeNative.id !== state.nativeTabId) {
      state.nativeTabId = activeNative.id;
      saveState();
    }
    // Wait: if the native tab isn't currently active (e.g. reload auto-restore while sidecar tab is active),
    // don't hijack unless slot exists and we are explicitly ready.
    const slot = findMatchingSidecarSlot(sidecarTab);
    if (!slot) {
      hideSplitVisuals({ keepState: true });
      return false;
    }
    if (sidecarTab.isActive && !activeNative) {
      // Sidecar is currently the host's active tab; switch native tab active so native pane renders.
      if (!pendingWarmToken || !warmTimerId) {
        triggerTabClick(nativeTab);
      }
      hideSplitVisuals({ keepState: true });
      return false;
    }

    const topEdge = headerRect.bottom;
    const availH = Math.max(0, Math.round(shellRect.bottom - topEdge));
    if (availH < 160) {
      hideSplitVisuals({ keepState: true });
      return false;
    }
    const innerH = Math.max(0, availH - SASH_H);
    const ratio = clampRatio(sashDrag ? sashDrag.currentRatio : state.ratio, availH);
    const topH = Math.round(innerH * ratio);
    const bottomH = innerH - topH;

    const sidecarIsTop = state.sidecarPos === 'top';
    const sidecarTop = sidecarIsTop ? topEdge : topEdge + topH + SASH_H;
    const sidecarH = sidecarIsTop ? topH : bottomH;
    const nativeH = sidecarIsTop ? bottomH : topH;
    const nativeMt = sidecarIsTop ? topH + SASH_H : 0;
    const sashTop = topEdge + topH;

    const leftEdge = bodyRect.left;
    const totalW = Math.round(bodyRect.width);
    const slotParent = slot.offsetParent || docOf()?.body;
    const spRect = slotParent?.getBoundingClientRect?.() || { left: 0, top: 0 };
    const relLeft = Math.round((leftEdge - spRect.left) * 2) / 2;
    const relTop = Math.round((sidecarTop - spRect.top) * 2) / 2;

    const sig = [
      state.sidecarPos, state.sidecarTabId, nativeTab?.id || '',
      Math.round(leftEdge), Math.round(topEdge), totalW, availH,
      topH, bottomH, relLeft, relTop,
    ].join('|');

    if (stampedBodyEl && stampedBodyEl !== refs.body) {
      try { stampedBodyEl.removeAttribute('data-ag-ss-native'); } catch {}
      clearStyleVar(stampedBodyEl, '--ag-ss-native-h');
      clearStyleVar(stampedBodyEl, '--ag-ss-native-mt');
    }
    if (stampedSlotEl && stampedSlotEl !== slot) {
      try { stampedSlotEl.removeAttribute('data-ag-ss-pinned'); } catch {}
      clearStyleVar(stampedSlotEl, '--ag-ss-slot-left');
      clearStyleVar(stampedSlotEl, '--ag-ss-slot-top');
      clearStyleVar(stampedSlotEl, '--ag-ss-slot-w');
      clearStyleVar(stampedSlotEl, '--ag-ss-slot-h');
    }

    refs.body.setAttribute('data-ag-ss-native', '1');
    setStyleVar(refs.body, '--ag-ss-native-h', `${nativeH}px`);
    setStyleVar(refs.body, '--ag-ss-native-mt', `${nativeMt}px`);
    stampedBodyEl = refs.body;

    slot.setAttribute('data-ag-ss-pinned', state.sidecarPos);
    setStyleVar(slot, '--ag-ss-slot-left', `${relLeft}px`);
    setStyleVar(slot, '--ag-ss-slot-top', `${relTop}px`);
    setStyleVar(slot, '--ag-ss-slot-w', `${totalW}px`);
    setStyleVar(slot, '--ag-ss-slot-h', `${sidecarH}px`);
    stampedSlotEl = slot;

    const sash = ensureSashMounted();
    if (sash) {
      sash.hidden = false;
      sash.setAttribute('data-visible', '1');
      sash.style.left = `${leftEdge}px`;
      sash.style.top = `${Math.round(sashTop)}px`;
      sash.style.width = `${bodyRect.width}px`;
      sash.style.height = `${SASH_H}px`;
    }

    clearStampedTabRoles();
    const nativePos = sidecarIsTop ? 'bottom' : 'top';
    try {
      sidecarTab.el.setAttribute('data-ag-ss-tab-role', state.sidecarPos);
      stampedTabEls.push(sidecarTab.el);
    } catch {}
    if (nativeTab?.el) {
      try {
        nativeTab.el.setAttribute('data-ag-ss-tab-role', nativePos);
        stampedTabEls.push(nativeTab.el);
      } catch {}
    }

    setHtmlAttr('data-ag-ss-active', '1');
    updateObservedTargets(refs, slot);

    if (sig !== lastAppliedSig || nativeH !== lastNativeH) {
      lastAppliedSig = sig;
      lastNativeH = nativeH;
      lastLayoutApplied = true;
      dispatchWindowResize();
    }
    return true;
  };

  const scheduleLayout = (immediate = false) => {
    if (destroyed) return;
    if (immediate) {
      if (layoutRafId && typeof cancelAnimationFrame === 'function') {
        try { cancelAnimationFrame(layoutRafId); } catch {}
        layoutRafId = 0;
      }
      layoutNow();
      return;
    }
    if (layoutRafId) return;
    if (typeof requestAnimationFrame === 'function') {
      layoutRafId = requestAnimationFrame(() => layoutNow());
    } else {
      layoutRafId = setTimeout(() => layoutNow(), 16);
    }
  };

  const activateSplit = ({ sidecarTabId, nativeTabId, sidecarPos, ratio } = {}) => {
    if (destroyed || !enabled) return false;
    const refs = getAuxRefs();
    if (!refs) return false;
    const tabs = listAuxTabs(refs);
    const sidecarTab = tabs.find((t) => t.id === sidecarTabId && t.isSidecar) || tabs.find((t) => t.isSidecar) || null;
    const nativeTab = tabs.find((t) => t.id === nativeTabId && !t.isSidecar) || tabs.find((t) => !t.isSidecar) || null;
    if (!sidecarTab || !nativeTab) return false;

    clearPendingWarm();
    state.active = true;
    state.sidecarTabId = sidecarTab.id;
    state.nativeTabId = nativeTab.id;
    state.sidecarPos = sidecarPos === 'top' ? 'top' : 'bottom';
    if (ratio !== undefined) state.ratio = clampRatio(ratio);
    saveState();

    const applyWithSlotReady = () => {
      if (!nativeTab.isActive) {
        const freshTabs = listAuxTabs(getAuxRefs());
        const freshNative = freshTabs.find((t) => t.id === nativeTab.id) || freshTabs.find((t) => !t.isSidecar);
        if (freshNative && !freshNative.isActive) triggerTabClick(freshNative);
      }
      scheduleLayout(true);
    };

    const existingSlot = findMatchingSidecarSlot(sidecarTab);
    if (existingSlot) {
      applyWithSlotReady();
      return true;
    }

    // Sidecar tab hasn't been mounted yet in this session; click it briefly so Antigravity
    // creates the persistent [data-testid="sidecar-iframe-slot"], then switch back to nativeTab.
    const token = pendingWarmToken;
    const startedAt = Date.now();
    triggerTabClick(sidecarTab);

    const poll = () => {
      warmTimerId = 0;
      if (destroyed || !enabled || token !== pendingWarmToken) return;
      const refsNow = getAuxRefs();
      const tabsNow = refsNow ? listAuxTabs(refsNow) : [];
      const scNow = tabsNow.find((t) => t.id === state.sidecarTabId && t.isSidecar) || null;
      const ntNow = tabsNow.find((t) => t.id === state.nativeTabId && !t.isSidecar) || tabsNow.find((t) => !t.isSidecar) || null;
      if (!scNow || !ntNow) return;
      const slotNow = findMatchingSidecarSlot(scNow);
      if (slotNow) {
        if (!ntNow.isActive) triggerTabClick(ntNow);
        scheduleLayout(true);
        return;
      }
      if (Date.now() - startedAt < MOUNT_WAIT_MAX_MS) {
        warmTimerId = setTimeout(poll, MOUNT_POLL_MS);
      } else {
        // Fallback: switch back to native tab cleanly rather than leaving user stranded
        if (!ntNow.isActive) triggerTabClick(ntNow);
        scheduleLayout(true);
      }
    };
    warmTimerId = setTimeout(poll, MOUNT_POLL_MS);
    return true;
  };

  const swap = () => {
    if (!state.active) return false;
    state.sidecarPos = state.sidecarPos === 'top' ? 'bottom' : 'top';
    saveState();
    scheduleLayout(true);
    return true;
  };

  const unsplit = () => {
    clearPendingWarm();
    hideSplitVisuals({ keepState: false });
    return true;
  };

  const setRatio = (ratio) => {
    const refs = getAuxRefs();
    const headerRect = refs?.header?.getBoundingClientRect?.();
    const shellRect = refs?.shell?.getBoundingClientRect?.();
    const availH = headerRect && shellRect ? Math.max(0, shellRect.bottom - headerRect.bottom) : 0;
    state.ratio = clampRatio(ratio, availH);
    saveState();
    if (state.active) scheduleLayout(true);
    return state.ratio;
  };

  const onSashPointerDown = (ev) => {
    if (ev.button !== undefined && ev.button !== 0) return;
    if (ev.target?.closest?.('.ag-ss-sash-btn')) return;
    const refs = getAuxRefs();
    if (!refs || !state.active) return;
    const headerRect = refs.header.getBoundingClientRect?.();
    const shellRect = refs.shell.getBoundingClientRect?.();
    if (!headerRect || !shellRect) return;
    const availH = Math.max(0, shellRect.bottom - headerRect.bottom);
    if (availH <= SASH_H + 80) return;

    ev.preventDefault?.();
    ev.stopPropagation?.();
    sashDrag = {
      startY: ev.clientY,
      bodyTop: headerRect.bottom,
      availH,
      startRatio: clampRatio(state.ratio, availH),
      currentRatio: clampRatio(state.ratio, availH),
    };
    setHtmlAttr('data-ag-ss-dragging', '1');
  };

  const resolveDragPair = (refs, dragInfo) => {
    const tabs = listAuxTabs(refs);
    if (dragInfo.isSidecar) {
      const pair =
        (state.active && tabs.find((t) => t.id === state.nativeTabId && !t.isSidecar)) ||
        tabs.find((t) => t.isActive && !t.isSidecar) ||
        tabs.find((t) => !t.isSidecar) ||
        null;
      return pair;
    }
    const pair =
      (state.active && tabs.find((t) => t.id === state.sidecarTabId && t.isSidecar)) ||
      tabs.find((t) => t.isActive && t.isSidecar) ||
      tabs.find((t) => t.isSidecar) ||
      null;
    return pair;
  };

  const onPointerDown = (ev) => {
    if (!enabled || destroyed) return;
    if (ev.button !== undefined && ev.button !== 0) return;
    const target = ev.target;
    if (!target || isOwnNode(target)) return;
    const tabEl = target.closest?.('.agy-aux-tab');
    if (!tabEl) return;
    const scroller = tabEl.closest?.('[data-testid="side-panel-tab-strip-scroller"]');
    if (!scroller) return;
    // Ignore close button inside a tab wrapper
    const innerBtn = target.closest?.('button');
    if (innerBtn) {
      const mainBtn = tabEl.querySelector?.('button[data-tab-id]');
      if (mainBtn && innerBtn !== mainBtn) return;
      const aria = String(innerBtn.getAttribute?.('aria-label') || '');
      if (/\bclose\b/i.test(aria)) return;
    }
    const refs = getAuxRefs();
    if (!refs || !refs.scroller.contains?.(tabEl)) return;
    const info = listAuxTabs(refs).find((t) => t.el === tabEl);
    if (!info) return;

    tabDrag = {
      tabId: info.id,
      label: info.label,
      isSidecar: info.isSidecar,
      startX: ev.clientX,
      startY: ev.clientY,
      active: false,
      canDrop: false,
      dropZone: null,
      pairTabId: '',
      pairLabel: '',
    };
  };

  const onPointerMove = (ev) => {
    if (sashDrag) {
      ev.preventDefault?.();
      const innerH = Math.max(1, sashDrag.availH - SASH_H);
      const nextRatio = clampRatio((ev.clientY - sashDrag.bodyTop - SASH_H / 2) / innerH, sashDrag.availH);
      if (nextRatio !== sashDrag.currentRatio) {
        sashDrag.currentRatio = nextRatio;
        scheduleLayout(true);
      }
      return;
    }
    if (!tabDrag || !enabled || destroyed) return;
    const refs = getAuxRefs();
    if (!refs) {
      hideDropOverlay();
      tabDrag.active = false;
      tabDrag.dropZone = null;
      return;
    }
    const auxRect = refs.auxPane.getBoundingClientRect?.();
    const headerRect = refs.header.getBoundingClientRect?.();
    if (!rectVisible(auxRect) || !headerRect) {
      hideDropOverlay();
      return;
    }
    const dy = ev.clientY - tabDrag.startY;
    const insideX = ev.clientX >= auxRect.left - 24 && ev.clientX <= auxRect.right + 24;
    const belowHeader = ev.clientY > headerRect.bottom + DRAG_HEADER_MARGIN_PX;
    if (!insideX || !belowHeader || (!tabDrag.active && dy < DRAG_VERTICAL_MIN_PX)) {
      if (tabDrag.active) {
        hideDropOverlay();
        tabDrag.active = false;
        tabDrag.dropZone = null;
      }
      return;
    }

    const pair = resolveDragPair(refs, tabDrag);
    const paneH = Math.max(1, auxRect.bottom - headerRect.bottom);
    const zone = ev.clientY < headerRect.bottom + paneH / 2 ? 'top' : 'bottom';
    tabDrag.active = true;
    tabDrag.dropZone = zone;
    tabDrag.canDrop = Boolean(pair);
    tabDrag.pairTabId = pair?.id || '';
    tabDrag.pairLabel = pair?.label || '';

    const msg = pair
      ? `Split ${zone} · ${tabDrag.label}`
      : 'Open a plugin tab (e.g. Usage Monitor) alongside a native tab to split';
    showDropOverlay(auxRect, headerRect.bottom, zone, tabDrag.canDrop, msg);
  };

  const finishSashDrag = (commit) => {
    if (!sashDrag) return;
    const nextRatio = commit ? sashDrag.currentRatio : sashDrag.startRatio;
    sashDrag = null;
    setHtmlAttr('data-ag-ss-dragging', null);
    state.ratio = clampRatio(nextRatio);
    saveState();
    scheduleLayout(true);
    dispatchWindowResize();
  };

  const onPointerUp = (ev) => {
    if (sashDrag) {
      finishSashDrag(ev.type !== 'pointercancel');
      return;
    }
    if (!tabDrag) return;
    const d = tabDrag;
    tabDrag = null;
    hideDropOverlay();

    if (ev.type === 'pointerup' && d.active && d.canDrop && d.dropZone && d.pairTabId) {
      suppressClickUntil = Date.now() + 320;
      if (d.isSidecar) {
        activateSplit({ sidecarTabId: d.tabId, nativeTabId: d.pairTabId, sidecarPos: d.dropZone });
      } else {
        activateSplit({
          sidecarTabId: d.pairTabId,
          nativeTabId: d.tabId,
          sidecarPos: d.dropZone === 'top' ? 'bottom' : 'top',
        });
      }
    }
  };

  const onDocClickCapture = (ev) => {
    if (allowInternalTabClick || !enabled || destroyed) return;
    if (Date.now() < suppressClickUntil) {
      const target = ev.target;
      if (target?.closest?.('.agy-aux-tab')) {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        ev.stopImmediatePropagation?.();
      }
      return;
    }
    if (!state.active) return;
    const target = ev.target;
    if (!target || isOwnNode(target)) return;
    const tabEl = target.closest?.('.agy-aux-tab');
    if (!tabEl) return;
    const refs = getAuxRefs();
    if (!refs || !refs.scroller.contains?.(tabEl)) return;
    // Allow close button clicks through
    const innerBtn = target.closest?.('button');
    const mainBtn = tabEl.querySelector?.('button[data-tab-id]');
    if (innerBtn && mainBtn && innerBtn !== mainBtn) return;

    const info = listAuxTabs(refs).find((t) => t.el === tabEl);
    if (!info) return;

    if (info.isSidecar) {
      if (info.id === state.sidecarTabId) {
        // Sidecar is already displayed in its split half; keep native pane mounted and focus the iframe.
        ev.preventDefault?.();
        ev.stopPropagation?.();
        ev.stopImmediatePropagation?.();
        try { stampedSlotEl?.querySelector?.('iframe')?.focus?.(); } catch {}
      } else {
        // Switching to a different sidecar tab exits split cleanly.
        unsplit();
      }
    } else if (info.id !== state.nativeTabId) {
      state.nativeTabId = info.id;
      saveState();
      scheduleLayout();
    }
  };

  const onKeyDown = (ev) => {
    if (ev.key !== 'Escape') return;
    if (sashDrag) {
      finishSashDrag(false);
    } else if (tabDrag) {
      tabDrag = null;
      hideDropOverlay();
    }
  };

  const onWinResize = () => {
    if (state.active) scheduleLayout();
  };

  const onTransitionEnd = (ev) => {
    if (!state.active) return;
    const prop = String(ev.propertyName || '');
    if (prop === 'width' || prop === 'height' || prop === 'flex-basis' || prop === 'transform') {
      scheduleLayout();
    }
  };

  const bindListeners = () => {
    if (listenersBound) return;
    const D = docOf();
    const W = winOf();
    if (!D || typeof D.addEventListener !== 'function') return;
    D.addEventListener('pointerdown', onPointerDown, true);
    D.addEventListener('pointermove', onPointerMove, true);
    D.addEventListener('pointerup', onPointerUp, true);
    D.addEventListener('pointercancel', onPointerUp, true);
    D.addEventListener('click', onDocClickCapture, true);
    D.addEventListener('keydown', onKeyDown, true);
    D.addEventListener('transitionend', onTransitionEnd, true);
    if (W && typeof W.addEventListener === 'function') {
      W.addEventListener('resize', onWinResize);
    }
    listenersBound = true;
  };

  const unbindListeners = () => {
    if (!listenersBound) return;
    const D = docOf();
    const W = winOf();
    if (D && typeof D.removeEventListener === 'function') {
      D.removeEventListener('pointerdown', onPointerDown, true);
      D.removeEventListener('pointermove', onPointerMove, true);
      D.removeEventListener('pointerup', onPointerUp, true);
      D.removeEventListener('pointercancel', onPointerUp, true);
      D.removeEventListener('click', onDocClickCapture, true);
      D.removeEventListener('keydown', onKeyDown, true);
      D.removeEventListener('transitionend', onTransitionEnd, true);
    }
    if (W && typeof W.removeEventListener === 'function') {
      W.removeEventListener('resize', onWinResize);
    }
    listenersBound = false;
  };

  const isRelevantMutation = (m) => {
    const t = m?.target;
    if (!t || isOwnNode(t)) return false;
    const tid = t.getAttribute?.('data-testid') || '';
    if (tid === 'sidecar-iframe-slot' || tid === 'side-panel-tab-strip-scroller' || tid === 'aux-pane-split') {
      return true;
    }
    if (t.closest?.('[data-testid="side-panel-tab-strip-scroller"], [data-testid="sidecar-iframe-slot"]')) {
      return true;
    }
    if (stampedBodyEl && t === stampedBodyEl.parentElement) return true;
    // Also detect newly added or removed aux pane / sidecar slot / tab nodes
    const checkNodes = (list) => {
      if (!list) return false;
      for (let i = 0; i < list.length; i += 1) {
        const n = list[i];
        if (!n || n.nodeType !== 1 || isOwnNode(n)) continue;
        const nt = n.getAttribute?.('data-testid') || '';
        if (nt === 'sidecar-iframe-slot' || nt === 'aux-pane-split' || nt === 'side-panel-tab-strip-scroller') return true;
        if (n.classList?.contains?.('agy-aux-tab')) return true;
        if (n.querySelector?.('[data-testid="sidecar-iframe-slot"], [data-testid="side-panel-tab-strip-scroller"], .agy-aux-tab')) return true;
      }
      return false;
    };
    return checkNodes(m.addedNodes) || checkNodes(m.removedNodes);
  };

  const startObserver = () => {
    if (docObserver || typeof MutationObserver !== 'function') return;
    const D = docOf();
    if (!D?.body) return;
    docObserver = new MutationObserver((mutations) => {
      if (destroyed || !enabled || !state.active) return;
      for (let i = 0; i < mutations.length; i += 1) {
        if (isRelevantMutation(mutations[i])) {
          scheduleLayout();
          return;
        }
      }
    });
    try {
      docObserver.observe(D.body, { childList: true, subtree: true });
    } catch {}
  };

  const teardownObservers = () => {
    try { docObserver?.disconnect?.(); } catch {}
    docObserver = null;
    try { slotObserver?.disconnect?.(); } catch {}
    slotObserver = null;
    observedSlotEl = null;
    try { resizeObserver?.disconnect?.(); } catch {}
    resizeObserver = null;
    observedTargets = [];
  };

  const teardown = () => {
    clearPendingWarm();
    if (layoutRafId) {
      try {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(layoutRafId);
        else clearTimeout(layoutRafId);
      } catch {}
      layoutRafId = 0;
    }
    if (resizeTimerId) {
      try { clearTimeout(resizeTimerId); } catch {}
      resizeTimerId = 0;
    }
    tabDrag = null;
    sashDrag = null;
    hideDropOverlay();
    hideSplitVisuals({ keepState: true });
    setHtmlAttr('data-ag-ss-dragging', null);
    setHtmlAttr('data-ag-ss-tab-dragging', null);
    teardownObservers();
    unbindListeners();
    try { sashEl?.remove?.(); } catch {}
    try { dropEl?.remove?.(); } catch {}
    sashEl = null;
    dropEl = null;
    dropZoneEl = null;
    dropBadgeEl = null;
    enabled = false;
  };

  const sync = (cfg) => {
    if (destroyed) return;
    const wantOn = !cfg || cfg.auxSplit !== 'off';
    if (!wantOn) {
      teardown();
      setHtmlAttr('data-ag-cs-aux-split', 'off');
      return;
    }
    if (!enabled) {
      enabled = true;
      loadState();
      bindListeners();
      startObserver();
    }
    setHtmlAttr('data-ag-cs-aux-split', 'on');
    scheduleLayout();
  };

  const destroy = () => {
    teardown();
    setHtmlAttr('data-ag-cs-aux-split', null);
  };

  const getState = () => ({ ...state });

  const getDebugState = () => ({
    enabled,
    destroyed,
    layoutApplied: lastLayoutApplied,
    state: { ...state },
    hasSash: Boolean(sashEl && sashEl.isConnected !== false),
    hasDrop: Boolean(dropEl && dropEl.isConnected !== false),
    sashVisible: Boolean(sashEl && !sashEl.hidden),
    draggingTab: Boolean(tabDrag?.active),
    draggingSash: Boolean(sashDrag),
    stampedBody: Boolean(stampedBodyEl),
    stampedSlot: Boolean(stampedSlotEl),
  });

  const api = {
    sync,
    destroy() {
      destroyed = true;
      destroy();
    },
    split: activateSplit,
    swap,
    unsplit,
    setRatio,
    getState,
    getDebugState,
    // Expose pure helpers for unit tests
    _clampRatio: clampRatio,
    _parseSidecarTabId: parseSidecarTabId,
  };

  G.__agPrismAuxSplit = api;
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : null);
