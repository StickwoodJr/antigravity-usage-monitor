/* AG Prism Per-Conversation Usage Efficiency Bridge (Channel 1) */
((G) => {
  'use strict';
  try { G.__agPrismEfficiencyCompare?.destroy?.(); } catch {}

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const STORAGE_KEY = 'ag-um:eff-compare.v1';
  const COMPARE_EVENT = 'ag-usage:efficiency-compare-change';
  const PALETTE = ['#10b981', '#3b82f6', '#f59e0b', '#a855f7', '#f43f5e', '#06b6d4'];
  const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const CONV_MENU_TEXT_RE = /\b(?:Rename|Pin|Unpin|Mark Unread|Mark Read|Archive|Unarchive|Delete)\b/i;

  let enabled = false;
  let destroyed = false;
  let listenersBound = false;
  let menuObserver = null;
  let decorateTimer = 0;
  let lastRowCtx = null; // { id, title, workspaceName, ts }

  const tabState = {
    open: false,
    active: false,
  };

  const docOf = () => G.document || null;
  const winOf = () => (G.window && typeof G.window === 'object' ? G.window : G);
  const storeOf = () => {
    try {
      return G.localStorage || winOf()?.localStorage || null;
    } catch {
      return null;
    }
  };

  const normalizeId = (raw) => String(raw || '').trim().toLowerCase();

  const pickNextColor = (items) => {
    const used = new Set((items || []).map((it) => it && it.color).filter(Boolean));
    for (let i = 0; i < PALETTE.length; i += 1) {
      if (!used.has(PALETTE[i])) return PALETTE[i];
    }
    return PALETTE[(items ? items.length : 0) % PALETTE.length];
  };

  const readItems = () => {
    try {
      const s = storeOf();
      const raw = s ? s.getItem(STORAGE_KEY) : '';
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed && parsed.items) ? parsed.items : [];
      const seen = new Set();
      const out = [];
      for (let i = 0; i < list.length; i += 1) {
        const it = list[i];
        const id = normalizeId(it && (it.id || it.cascadeId));
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push({
          id,
          title: String((it && it.title) || '').trim() || ('Conversation ' + id.slice(0, 8)),
          workspaceName: String((it && (it.workspaceName || it.project)) || '').trim(),
          enabled: !it || it.enabled !== false,
          color: it && typeof it.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(it.color)
            ? it.color
            : PALETTE[out.length % PALETTE.length],
        });
        if (out.length >= 12) break;
      }
      return out;
    } catch {
      return [];
    }
  };

  const writeItems = (items) => {
    try {
      const s = storeOf();
      if (s) s.setItem(STORAGE_KEY, JSON.stringify({ v: 1, items }));
    } catch {}
  };

  const emitCompareChange = () => {
    const W = winOf();
    const items = readItems();
    try {
      if (W && typeof W.dispatchEvent === 'function' && typeof G.CustomEvent === 'function') {
        W.dispatchEvent(new G.CustomEvent(COMPARE_EVENT, {
          detail: {
            items,
            tabOpen: tabState.open,
            tabActive: tabState.active,
          },
        }));
      }
    } catch {}
    try {
      G.__agPrismPinnedTabs?.refresh?.();
      winOf()?.__agPrismPinnedTabs?.refresh?.();
    } catch {}
  };

  const extractRowIdFromFiber = (row) => {
    if (!row || typeof row !== 'object') return '';
    try {
      let fk = '';
      for (const k of Object.keys(row)) {
        if (k.startsWith('__reactFiber$') || k.startsWith('__reactProps$')) {
          fk = k;
          break;
        }
      }
      if (!fk) return '';
      let f = row[fk];
      for (let step = 0; step < 12 && f; step += 1) {
        const propsList = [f.memoizedProps, f.pendingProps];
        for (let p = 0; p < propsList.length; p += 1) {
          const pr = propsList[p];
          if (!pr || typeof pr !== 'object') continue;
          const direct = pr.cascadeId || pr.conversationId || pr.sessionId || (pr.conversation && pr.conversation.id) || (pr.trajectory && pr.trajectory.id);
          if (typeof direct === 'string' && UUID_RE.test(direct)) {
            return direct.match(UUID_RE)[0].toLowerCase();
          }
          if (typeof pr.href === 'string') {
            const m = pr.href.match(UUID_RE);
            if (m) return m[0].toLowerCase();
          }
        }
        f = f.return;
      }
    } catch {}
    return '';
  };

  const extractRowMeta = (row) => {
    if (!row) return null;
    let id = normalizeId(
      (row.dataset && (row.dataset.agPtRowId || row.dataset.cascadeId)) ||
      (row.getAttribute && (row.getAttribute('data-cascade-id') || row.getAttribute('data-conversation-id'))) ||
      ''
    );
    if (!id || !UUID_RE.test(id)) {
      const href = String((row.getAttribute && row.getAttribute('href')) || '');
      const mh = href.match(UUID_RE);
      if (mh) id = mh[0].toLowerCase();
    }
    if (!id) {
      const link = row.querySelector && row.querySelector('a[href*="/c/"], a[href]');
      const lhref = String((link && link.getAttribute && link.getAttribute('href')) || '');
      const ml = lhref.match(UUID_RE);
      if (ml) id = ml[0].toLowerCase();
    }
    if (!id) id = extractRowIdFromFiber(row);
    if (!id) return null;

    let title = '';
    try {
      const span = row.querySelector && (row.querySelector('.truncate') || row.querySelector('span'));
      title = String((span && span.textContent) || '').trim();
    } catch {}
    if (!title) title = String(row.textContent || '').trim().split('\n')[0].trim();

    let workspaceName = '';
    try {
      const grp = row.closest && row.closest('div');
      let p = grp;
      for (let i = 0; i < 4 && p && !workspaceName; i += 1) {
        const hdr = p.querySelector && p.querySelector('[data-testid="project-header"]');
        if (hdr) workspaceName = String(hdr.textContent || '').trim();
        p = p.parentElement;
      }
    } catch {}

    return { id, title: title || ('Conversation ' + id.slice(0, 8)), workspaceName };
  };

  const makeTrendSvg = () => {
    const D = docOf();
    if (!D || typeof D.createElementNS !== 'function') return null;
    const svg = D.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const p1 = D.createElementNS(SVG_NS, 'path');
    p1.setAttribute('d', 'M2 11.5l3.8-4.2 3 2.5 5.2-5.3');
    const p2 = D.createElementNS(SVG_NS, 'path');
    p2.setAttribute('d', 'M10.8 4.5H14v3.2');
    svg.appendChild(p1);
    svg.appendChild(p2);
    return svg;
  };

  const decorateSidebarDots = () => {
    const D = docOf();
    if (!D || typeof D.querySelectorAll !== 'function') return;
    const items = readItems();
    const map = new Map();
    for (let i = 0; i < items.length; i += 1) map.set(items[i].id, items[i]);

    const rows = D.querySelectorAll('[data-testid="conversation-row-sidebar"]');
    for (const row of rows) {
      const meta = extractRowMeta(row);
      const cid = meta ? meta.id : '';
      const entry = cid ? map.get(cid) : null;
      let dot = row.querySelector && row.querySelector('.ag-eff-compare-dot');
      if (!entry) {
        if (dot) dot.remove();
        continue;
      }
      if (!dot) {
        dot = D.createElement('span');
        dot.className = 'ag-eff-compare-dot';
        dot.setAttribute('data-ag-owned', '1');
        dot.setAttribute('data-prism-ignore', '1');
        dot.setAttribute('aria-hidden', 'true');
        const star = row.querySelector && row.querySelector('.ag-pt-star-btn');
        if (star && star.parentElement === row) row.insertBefore(dot, star);
        else row.appendChild(dot);
      }
      const nextState = entry.enabled ? 'on' : 'off';
      if (dot.getAttribute('data-eff-state') !== nextState) {
        dot.setAttribute('data-eff-state', nextState);
      }
      dot.style && dot.style.setProperty && dot.style.setProperty('--ag-eff-dot-color', entry.color);
      dot.setAttribute('title', entry.enabled ? 'Plotted on Usage efficiency' : 'In Usage efficiency (toggled off)');
    }
  };

  const scheduleDecorate = () => {
    if (decorateTimer || !enabled || destroyed) return;
    decorateTimer = setTimeout(() => {
      decorateTimer = 0;
      if (enabled && !destroyed) decorateSidebarDots();
    }, 30);
  };

  const addConversationAndOpen = (meta) => {
    if (!meta || !meta.id) return readItems();
    const id = normalizeId(meta.id);
    if (!id) return readItems();
    const cur = readItems();
    const nextTitle = String(meta.title || '').trim();
    const nextWs = String(meta.workspaceName || '').trim();
    const existingIdx = cur.findIndex((it) => it.id === id);
    let next;
    if (existingIdx >= 0) {
      next = cur.map((it, idx) =>
        idx === existingIdx
          ? {
              ...it,
              enabled: true,
              title: nextTitle || it.title,
              workspaceName: nextWs || it.workspaceName,
            }
          : it
      );
    } else {
      next = [
        ...cur.slice(0, 11),
        {
          id,
          title: nextTitle || ('Conversation ' + id.slice(0, 8)),
          workspaceName: nextWs,
          enabled: true,
          color: pickNextColor(cur),
        },
      ];
    }
    writeItems(next);
    tabState.open = true;
    tabState.active = true;
    emitCompareChange();
    decorateSidebarDots();
    const ov = winOf().__AGUsageMonitorOverlay || G.__AGUsageMonitorOverlay;
    try {
      ov && typeof ov.openEfficiencyComparison === 'function' && ov.openEfficiencyComparison({ items: next, activeId: id });
    } catch {}
    return next;
  };

  const activateTab = () => {
    tabState.open = true;
    tabState.active = true;
    emitCompareChange();
    const ov = winOf().__AGUsageMonitorOverlay || G.__AGUsageMonitorOverlay;
    try {
      ov && typeof ov.openEfficiencyComparison === 'function' && ov.openEfficiencyComparison({ items: readItems() });
    } catch {}
  };

  const deactivateTab = () => {
    if (!tabState.active) return;
    tabState.active = false;
    emitCompareChange();
    const ov = winOf().__AGUsageMonitorOverlay || G.__AGUsageMonitorOverlay;
    try {
      ov && typeof ov.closeEfficiencyComparison === 'function' && ov.closeEfficiencyComparison({ keepTab: true });
    } catch {}
  };

  const closeTab = () => {
    tabState.open = false;
    tabState.active = false;
    emitCompareChange();
    const ov = winOf().__AGUsageMonitorOverlay || G.__AGUsageMonitorOverlay;
    try {
      ov && typeof ov.closeEfficiencyComparison === 'function' && ov.closeEfficiencyComparison({ keepTab: false });
    } catch {}
  };

  const closeHostMenu = (menuEl) => {
    const D = docOf();
    const W = winOf();
    try {
      if (typeof G.KeyboardEvent === 'function') {
        const tgt = (D && D.activeElement) || menuEl || (D && D.body);
        tgt && tgt.dispatchEvent && tgt.dispatchEvent(new G.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
        W && W.dispatchEvent && W.dispatchEvent(new G.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
      }
    } catch {}
  };

  const resolveMenuTargetMeta = (menuEl) => {
    if (lastRowCtx && Date.now() - lastRowCtx.ts < 1200) {
      return lastRowCtx;
    }
    const D = docOf();
    if (!D || typeof D.querySelector !== 'function') return null;
    const expandedRow =
      D.querySelector('[data-testid="conversation-row-sidebar"][aria-expanded="true"]') ||
      D.querySelector('[data-testid="conversation-row-sidebar"][data-state="open"]') ||
      D.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
    const meta = expandedRow ? extractRowMeta(expandedRow) : null;
    if (meta) return { ...meta, ts: Date.now() };
    if (menuEl && CONV_MENU_TEXT_RE.test(String(menuEl.textContent || ''))) {
      // Fallback: match active route if user right-clicked currently selected chat without row marker
      const m = String((winOf().location && winOf().location.pathname) || '').match(/\/c\/([a-f0-9-]{36})/i);
      if (m) return { id: m[1].toLowerCase(), title: '', workspaceName: '', ts: Date.now() };
    }
    return null;
  };

  const injectIntoMenu = (menuEl) => {
    const D = docOf();
    if (!D || !menuEl || menuEl.nodeType !== 1) return;
    if (menuEl.getAttribute('data-ag-eff-injected') === '1') return;
    if (menuEl.closest && menuEl.closest('.ag-cs-ctx-menu, .ag-cs-diff-ctx-menu, [data-testid="model-selector-panel"], #ag-usage-monitor-portal')) return;
    if (menuEl.matches && menuEl.matches('[data-testid="context-menu-submenu-popup"]')) return;

    const menuText = String(menuEl.textContent || '');
    const isFreshRowCtx = Boolean(lastRowCtx && Date.now() - lastRowCtx.ts < 1200);
    if (!isFreshRowCtx && !CONV_MENU_TEXT_RE.test(menuText)) return;

    const targetMeta = resolveMenuTargetMeta(menuEl);
    if (!targetMeta || !targetMeta.id) return;

    menuEl.setAttribute('data-ag-eff-injected', '1');

    const items = readItems();
    const isAdded = items.some((it) => it.id === targetMeta.id);

    const sep = D.createElement('div');
    sep.className = 'ag-eff-menu-sep';
    sep.setAttribute('role', 'separator');
    sep.setAttribute('data-ag-owned', '1');

    const btn = D.createElement('div');
    btn.className = 'ag-eff-menu-item';
    btn.setAttribute('role', 'menuitem');
    btn.setAttribute('tabindex', '0');
    btn.setAttribute('data-ag-owned', '1');
    btn.setAttribute('data-ag-eff-cid', targetMeta.id);
    if (isAdded) btn.setAttribute('data-eff-added', '1');

    const icon = makeTrendSvg();
    if (icon) btn.appendChild(icon);

    const lbl = D.createElement('span');
    lbl.className = 'ag-eff-menu-label';
    lbl.textContent = 'Usage efficiency';
    btn.appendChild(lbl);

    if (isAdded) {
      const chk = D.createElement('span');
      chk.className = 'ag-eff-menu-check';
      chk.textContent = '✓';
      btn.appendChild(chk);
    }

    const triggerAction = (ev) => {
      ev && ev.preventDefault && ev.preventDefault();
      ev && ev.stopPropagation && ev.stopPropagation();
      ev && ev.stopImmediatePropagation && ev.stopImmediatePropagation();
      closeHostMenu(menuEl);
      addConversationAndOpen(targetMeta);
    };

    btn.addEventListener('click', triggerAction);
    btn.addEventListener('keydown', (ev) => {
      if (ev && (ev.key === 'Enter' || ev.key === ' ')) triggerAction(ev);
    });

    // Prefer inserting cleanly before Copy/Archive/Delete if located
    const menuItems = menuEl.querySelectorAll ? menuEl.querySelectorAll('[role="menuitem"]') : [];
    let anchor = null;
    for (const mi of menuItems) {
      if (/\b(?:Copy|Archive|Delete)\b/i.test(String(mi.textContent || ''))) {
        anchor = mi;
        break;
      }
    }
    if (anchor && anchor.parentElement === menuEl) {
      menuEl.insertBefore(sep, anchor);
      menuEl.insertBefore(btn, anchor);
    } else {
      menuEl.appendChild(sep);
      menuEl.appendChild(btn);
    }
  };

  const scanMenusInNode = (node) => {
    if (!node || node.nodeType !== 1) return;
    if (node.matches && node.matches('[data-testid="context-menu-popup"], [role="menu"]')) {
      injectIntoMenu(node);
    }
    const nested = node.querySelectorAll ? node.querySelectorAll('[data-testid="context-menu-popup"], [role="menu"]') : [];
    for (const m of nested) injectIntoMenu(m);
  };

  const onPointerCapture = (ev) => {
    if (!enabled || destroyed || !ev || !ev.target) return;
    const t = ev.target;
    if (t.closest && t.closest('.ag-eff-menu-item, .ag-pt-tab, #ag-usage-monitor-portal')) return;
    const row = t.closest && t.closest('[data-testid="conversation-row-sidebar"]');
    if (row) {
      const meta = extractRowMeta(row);
      if (meta) {
        lastRowCtx = { ...meta, ts: Date.now() };
      }
      // If clicking directly on a row title (not its 3-dots trigger button or star) while efficiency tab is active, return to chat
      const isTrigger = Boolean(
        t.closest &&
        t.closest('button, [aria-haspopup="menu"], .ag-pt-star-btn, [data-testid*="more"], [data-testid*="menu"]')
      );
      if (!isTrigger && ev.type === 'pointerdown' && ev.button === 0 && tabState.active) {
        deactivateTab();
      }
    }
  };

  const onStorageSync = (ev) => {
    if (!enabled || destroyed) return;
    if (!ev || ev.key === null || ev.key === STORAGE_KEY) {
      scheduleDecorate();
      try { G.__agPrismPinnedTabs?.refresh?.(); } catch {}
    }
  };

  const onCompareEventSync = (ev) => {
    if (!enabled || destroyed) return;
    const detail = (ev && ev.detail) || {};
    if (typeof detail.tabOpen === 'boolean') tabState.open = detail.tabOpen;
    if (typeof detail.tabActive === 'boolean') tabState.active = detail.tabActive;
    scheduleDecorate();
  };

  const attach = () => {
    const D = docOf();
    const W = winOf();
    if (!D) return;
    if (!listenersBound && W && typeof W.addEventListener === 'function') {
      listenersBound = true;
      W.addEventListener('pointerdown', onPointerCapture, true);
      W.addEventListener('contextmenu', onPointerCapture, true);
      W.addEventListener('storage', onStorageSync);
      W.addEventListener(COMPARE_EVENT, onCompareEventSync);
    }
    if (!menuObserver && typeof G.MutationObserver === 'function' && D.body) {
      menuObserver = new G.MutationObserver((muts) => {
        if (!enabled || destroyed) return;
        let sawSidebarMut = false;
        for (let i = 0; i < muts.length; i += 1) {
          const mut = muts[i];
          if (mut.addedNodes) {
            for (let j = 0; j < mut.addedNodes.length; j += 1) {
              const n = mut.addedNodes[j];
              if (!n || n.nodeType !== 1) continue;
              if (n.getAttribute && n.getAttribute('data-ag-owned') === '1') continue;
              scanMenusInNode(n);
              if (
                (n.matches && n.matches('[data-testid="conversation-row-sidebar"]')) ||
                (n.querySelector && n.querySelector('[data-testid="conversation-row-sidebar"]'))
              ) {
                sawSidebarMut = true;
              }
            }
          }
        }
        if (sawSidebarMut) scheduleDecorate();
      });
      try { menuObserver.observe(D.body, { childList: true, subtree: true }); } catch {}
    }
    scheduleDecorate();
  };

  const cleanup = () => {
    if (decorateTimer) {
      clearTimeout(decorateTimer);
      decorateTimer = 0;
    }
    try { menuObserver && menuObserver.disconnect(); } catch {}
    menuObserver = null;
    const W = winOf();
    if (listenersBound && W && typeof W.removeEventListener === 'function') {
      W.removeEventListener('pointerdown', onPointerCapture, true);
      W.removeEventListener('contextmenu', onPointerCapture, true);
      W.removeEventListener('storage', onStorageSync);
      W.removeEventListener(COMPARE_EVENT, onCompareEventSync);
      listenersBound = false;
    }
    const D = docOf();
    if (D && typeof D.querySelectorAll === 'function') {
      try { D.querySelectorAll('.ag-eff-compare-dot, .ag-eff-menu-sep, .ag-eff-menu-item').forEach((n) => n.remove()); } catch {}
      try { D.querySelectorAll('[data-ag-eff-injected]').forEach((n) => n.removeAttribute('data-ag-eff-injected')); } catch {}
    }
  };

  const sync = () => {
    destroyed = false;
    enabled = true;
    attach();
  };

  const destroy = () => {
    destroyed = true;
    enabled = false;
    cleanup();
  };

  const getTabState = () => {
    const items = readItems();
    return {
      open: tabState.open,
      active: tabState.active,
      activeCount: items.filter((i) => i.enabled).length,
      totalCount: items.length,
    };
  };

  const api = {
    sync,
    destroy,
    getItems: readItems,
    addConversationAndOpen,
    activateTab,
    deactivateTab,
    closeTab,
    getTabState,
  };

  G.__agPrismEfficiencyCompare = api;
  const W = winOf();
  if (W && W !== G) W.__agPrismEfficiencyCompare = api;
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
