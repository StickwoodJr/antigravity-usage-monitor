/* AG Prism Per-Conversation Usage Efficiency Bridge (Channel 1) */
((G) => {
  'use strict';
  try { G.__agPrismEfficiencyCompare?.destroy?.(); } catch {}

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const STORAGE_KEY = 'ag-um:eff-compare.v1';
  const COMPARE_EVENT = 'ag-usage:efficiency-compare-change';
  const MSG_COMMAND = 'ag-usage:efficiency-compare-command';
  const MSG_SYNC = 'ag-usage:efficiency-compare-sync';
  const MSG_ACK = 'ag-usage:efficiency-compare-ack';
  const MSG_READY = 'ag-usage-monitor:efficiency-ready';
  const MSG_SIDECAR_READY = 'ag-usage-monitor:sidecar-ready';
  const MSG_OPEN_REQUEST = 'ag-usage:efficiency-compare-open-request';
  const SIDECAR_IFRAME_SEL =
    'iframe[data-testid="sidecar-iframe"], [data-testid="sidecar-iframe-slot"] iframe, [data-testid="aux-pane-split"] iframe, iframe[src*="usage-monitor"], iframe[src*="/efficiency"], iframe[src^="plugin://"]';
  const EFFICIENCY_TAB_LABEL_RE =
    /^(?:usage\s*monitor\s*[-:–—/·]\s*)?usage\s*efficiency$/i;
  const PLUGINS_MENU_ITEM_RE = /^plugins\b/i;
  const PALETTE = ['#10b981', '#3b82f6', '#f59e0b', '#a855f7', '#f43f5e', '#06b6d4'];
  const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const CONV_MENU_TEXT_RE = /\b(?:Rename|Pin|Unpin|Mark Unread|Mark Read|Archive|Unarchive|Delete)\b/i;

  let enabled = false;
  let destroyed = false;
  let listenersBound = false;
  let menuObserver = null;
  let decorateTimer = 0;
  let lastRowCtx = null; // { id, title, workspaceName, ts }
  let pendingCommand = null; // { action, items, activeId, ts, ackedByEfficiency }
  let retryTimers = [];
  let sidebarMenuTimers = [];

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
  const normalizeLabel = (raw) => String(raw || '').replace(/\s+/g, ' ').trim();

  const pickNextColor = (items) => {
    const used = new Set((items || []).map((it) => it && it.color).filter(Boolean));
    for (let i = 0; i < PALETTE.length; i += 1) {
      if (!used.has(PALETTE[i])) return PALETTE[i];
    }
    return PALETTE[(items ? items.length : 0) % PALETTE.length];
  };

  const sanitizeItems = (list) => {
    const src = Array.isArray(list) ? list : [];
    const seen = new Set();
    const out = [];
    for (let i = 0; i < src.length; i += 1) {
      const it = src[i];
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
  };

  const hasStoredKey = () => {
    try {
      const s = storeOf();
      return Boolean(s && s.getItem(STORAGE_KEY) !== null);
    } catch {
      return false;
    }
  };

  const readItems = () => {
    try {
      const s = storeOf();
      const raw = s ? s.getItem(STORAGE_KEY) : '';
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed && parsed.items) ? parsed.items : [];
      return sanitizeItems(list);
    } catch {
      return [];
    }
  };

  const writeItems = (items) => {
    try {
      const s = storeOf();
      if (s) s.setItem(STORAGE_KEY, JSON.stringify({ v: 1, items: sanitizeItems(items) }));
    } catch {}
  };

  const clearRetryTimers = () => {
    for (let i = 0; i < retryTimers.length; i += 1) {
      try { clearTimeout(retryTimers[i]); } catch {}
    }
    retryTimers = [];
  };

  const clearSidebarMenuTimers = () => {
    for (let i = 0; i < sidebarMenuTimers.length; i += 1) {
      try { clearTimeout(sidebarMenuTimers[i]); } catch {}
    }
    sidebarMenuTimers = [];
  };

  const isVisibleElement = (el) => {
    if (!el || el.hidden === true || el.isConnected === false) return false;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
    const st = el.style;
    if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return false;
    return true;
  };

  const triggerElementClick = (el) => {
    if (!el) return false;
    try {
      if (typeof el.click === 'function') {
        el.click();
        return true;
      }
      if (typeof el.dispatchEvent === 'function') {
        el.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
        return true;
      }
    } catch {}
    return false;
  };

  const isOwnInjectedElement = (el) => {
    if (!el) return false;
    if (el.getAttribute && el.getAttribute('data-ag-owned') === '1') return true;
    if (el.closest && el.closest('#ag-prism-pinned-tabs, #ag-usage-monitor-portal, [data-ag-owned="1"], .ag-eff-menu-item')) {
      return true;
    }
    return false;
  };

  const findEfficiencySidebarTab = () => {
    const D = docOf();
    if (!D || typeof D.querySelectorAll !== 'function') return null;
    const matchesTarget = (el) => {
      if (!el || !isVisibleElement(el) || isOwnInjectedElement(el)) return false;
      if (el.closest && el.closest('[data-testid="new-tab-search-input"]')) return false;
      const aria = normalizeLabel(el.getAttribute && el.getAttribute('aria-label'));
      const title = normalizeLabel(el.getAttribute && el.getAttribute('title'));
      const text = normalizeLabel(el.textContent);
      if (/\bclose\b/i.test(aria) || /\bclose\b/i.test(title) || /\bclose\b/i.test(text)) {
        return false;
      }
      return (
        EFFICIENCY_TAB_LABEL_RE.test(aria) ||
        EFFICIENCY_TAB_LABEL_RE.test(title) ||
        EFFICIENCY_TAB_LABEL_RE.test(text)
      );
    };
    try {
      const tabs = D.querySelectorAll('.agy-aux-tab, [role="tab"]');
      for (const el of tabs) {
        if (matchesTarget(el)) return el;
      }
      const auxSplit = D.querySelector && D.querySelector('[data-testid="aux-pane-split"]');
      if (auxSplit && typeof auxSplit.querySelectorAll === 'function') {
        const btns = auxSplit.querySelectorAll('button, [role="button"], [role="option"]');
        for (const el of btns) {
          if (matchesTarget(el)) return el;
        }
      }
    } catch {}
    return null;
  };

  const ensureAuxPaneExpanded = () => {
    const D = docOf();
    if (!D || typeof D.querySelector !== 'function') return;
    try {
      const auxSash = D.querySelector('[data-testid="aux-pane-sash"]');
      const auxSplit = D.querySelector('[data-testid="aux-pane-split"]');
      const auxPane = (auxSash && auxSash.nextElementSibling) || (auxSplit && auxSplit.lastElementChild) || null;
      if (auxPane && typeof auxPane.getBoundingClientRect === 'function') {
        const r = auxPane.getBoundingClientRect();
        if (r && r.width > 0 && r.width < 40) {
          const toggle = D.querySelector('[data-testid="toggle-aux-sidebar"]');
          if (toggle && !isOwnInjectedElement(toggle)) triggerElementClick(toggle);
        }
      }
    } catch {}
  };

  const isTabActive = (el) => {
    if (!el || !el.getAttribute) return false;
    return (
      el.getAttribute('aria-selected') === 'true' ||
      el.getAttribute('aria-pressed') === 'true' ||
      el.getAttribute('data-state') === 'active' ||
      el.getAttribute('data-active') === 'true' ||
      el.getAttribute('data-active') === '1' ||
      Boolean(el.classList && (el.classList.contains('active') || el.classList.contains('is-active')))
    );
  };

  const findAuxPaneAddButton = () => {
    const D = docOf();
    if (!D || typeof D.querySelectorAll !== 'function') return null;
    try {
      const auxTabs = Array.from(
        D.querySelectorAll('.agy-aux-tab, [data-testid="aux-pane-split"] [role="tab"]')
      ).filter((el) => el && isVisibleElement(el) && !isOwnInjectedElement(el));
      const tabs =
        auxTabs.length > 0
          ? auxTabs
          : Array.from(D.querySelectorAll('[role="tab"]')).filter(
              (el) => el && isVisibleElement(el) && !isOwnInjectedElement(el)
            );
      for (const tab of tabs) {
        const tablist = (tab.closest && tab.closest('[role="tablist"]')) || tab.parentElement;
        if (!tablist) continue;
        const scope = tablist.parentElement || tablist;
        const btns = Array.from(scope.querySelectorAll('button, [role="button"]')).filter(
          (b) =>
            b &&
            isVisibleElement(b) &&
            !isOwnInjectedElement(b) &&
            (b.getAttribute && b.getAttribute('role')) !== 'tab' &&
            !(b.classList && b.classList.contains('agy-aux-tab'))
        );
        for (const b of btns) {
          const label = normalizeLabel(
            `${(b.getAttribute && b.getAttribute('aria-label')) || ''} ${(b.getAttribute && b.getAttribute('title')) || ''} ${(b.getAttribute && b.getAttribute('data-testid')) || ''} ${b.textContent || ''}`
          );
          if (/(?:close|maxim|minim|collapse|dismiss|customize)/i.test(label)) continue;
          if (/(?:add|new|open|plugin|panel|tab|more|\+)/i.test(label) || (b.getAttribute && b.getAttribute('aria-haspopup'))) {
            return b;
          }
        }
        const nextSib = tablist.nextElementSibling;
        if (nextSib && isVisibleElement(nextSib) && !isOwnInjectedElement(nextSib)) {
          const btn =
            (nextSib.tagName && nextSib.tagName.toLowerCase() === 'button') ||
            (nextSib.getAttribute && nextSib.getAttribute('role') === 'button')
              ? nextSib
              : nextSib.querySelector && nextSib.querySelector('button, [role="button"]');
          if (btn && isVisibleElement(btn) && !isOwnInjectedElement(btn)) {
            const label = normalizeLabel(
              `${(btn.getAttribute && btn.getAttribute('aria-label')) || ''} ${(btn.getAttribute && btn.getAttribute('title')) || ''}`
            );
            if (!/(?:close|maxim|minim|collapse|dismiss|customize)/i.test(label)) return btn;
          }
        }
      }
      const auxSplit = D.querySelector && D.querySelector('[data-testid="aux-pane-split"]');
      if (auxSplit && typeof auxSplit.querySelectorAll === 'function') {
        const btns = Array.from(auxSplit.querySelectorAll('button, [role="button"]')).filter(
          (b) => b && isVisibleElement(b) && !isOwnInjectedElement(b) && !(b.classList && b.classList.contains('agy-aux-tab'))
        );
        for (const b of btns) {
          const label = normalizeLabel(
            `${(b.getAttribute && b.getAttribute('aria-label')) || ''} ${(b.getAttribute && b.getAttribute('title')) || ''} ${(b.getAttribute && b.getAttribute('data-testid')) || ''} ${b.textContent || ''}`
          );
          if (/(?:close|maxim|minim|collapse|dismiss|customize)/i.test(label)) continue;
          if (/(?:new\s*tab|add\s*tab|open\s*tab|^\+$)/i.test(label)) return b;
        }
      }
    } catch {}
    return null;
  };

  const findOpenMenuCandidate = (pattern) => {
    const D = docOf();
    if (!D || typeof D.querySelectorAll !== 'function') return null;
    try {
      if (pattern === PLUGINS_MENU_ITEM_RE && typeof D.querySelector === 'function') {
        const explicit = D.querySelector('[data-testid="plugins-submenu-trigger"]');
        if (explicit && isVisibleElement(explicit) && !isOwnInjectedElement(explicit)) {
          return explicit;
        }
      }
      const items = D.querySelectorAll('[role="menuitem"], [role="option"], [data-radix-collection-item]');
      for (const el of items) {
        if (!el || !isVisibleElement(el) || isOwnInjectedElement(el)) continue;
        const text = normalizeLabel(el.textContent);
        const aria = normalizeLabel(el.getAttribute && el.getAttribute('aria-label'));
        if (pattern.test(text) || pattern.test(aria)) return el;
      }
    } catch {}
    return null;
  };

  const focusOrOpenEfficiencySidebarTab = (items, activeId) => {
    const existingTab = findEfficiencySidebarTab();
    if (existingTab) {
      if (!isTabActive(existingTab)) {
        triggerElementClick(existingTab);
      }
      ensureAuxPaneExpanded();
      return true;
    }

    const ov = winOf().__AGUsageMonitorOverlay || G.__AGUsageMonitorOverlay;
    if (ov && typeof ov.openEfficiencyComparison === 'function') {
      try {
        if (ov.openEfficiencyComparison({ items, activeId })) {
          return true;
        }
      } catch {}
    }

    const immediateItem = findOpenMenuCandidate(EFFICIENCY_TAB_LABEL_RE);
    if (immediateItem) {
      triggerElementClick(immediateItem);
      return true;
    }

    const addBtn = findAuxPaneAddButton();
    if (addBtn) {
      clearSidebarMenuTimers();
      triggerElementClick(addBtn);
      let attempts = 0;
      const poll = () => {
        attempts += 1;
        const targetItem = findOpenMenuCandidate(EFFICIENCY_TAB_LABEL_RE) || findEfficiencySidebarTab();
        if (targetItem) {
          triggerElementClick(targetItem);
          clearSidebarMenuTimers();
          return;
        }
        const pluginsItem = findOpenMenuCandidate(PLUGINS_MENU_ITEM_RE);
        if (pluginsItem && attempts >= 2) {
          triggerElementClick(pluginsItem);
        }
        if (attempts < 10) {
          const id = setTimeout(poll, 30);
          sidebarMenuTimers.push(id);
        }
      };
      const firstId = setTimeout(poll, 25);
      sidebarMenuTimers.push(firstId);
      return true;
    }

    return false;
  };

  const getSidecarFrames = () => {
    const D = docOf();
    if (!D || typeof D.querySelectorAll !== 'function') return [];
    try {
      return Array.from(D.querySelectorAll(SIDECAR_IFRAME_SEL));
    } catch {
      return [];
    }
  };

  const postCommandToTarget = (targetWin, payload) => {
    if (!targetWin || typeof targetWin.postMessage !== 'function') return false;
    try {
      targetWin.postMessage(payload, '*');
      return true;
    } catch {
      return false;
    }
  };

  const broadcastCompareCommand = ({ action = 'sync', items = readItems(), activeId = '', excludeSource = null } = {}) => {
    const frames = getSidecarFrames();
    const payload = {
      type: MSG_COMMAND,
      action,
      items: sanitizeItems(items),
      activeId: normalizeId(activeId),
    };
    let sent = 0;
    for (let i = 0; i < frames.length; i += 1) {
      const cw = frames[i] && frames[i].contentWindow;
      if (!cw || (excludeSource && cw === excludeSource)) continue;
      if (postCommandToTarget(cw, payload)) sent += 1;
    }
    return sent;
  };

  const emitCompareChange = (items) => {
    const W = winOf();
    const list = Array.isArray(items) ? items : readItems();
    try {
      if (W && typeof W.dispatchEvent === 'function' && typeof G.CustomEvent === 'function') {
        const existingTab = findEfficiencySidebarTab();
        W.dispatchEvent(new G.CustomEvent(COMPARE_EVENT, {
          detail: {
            items: list,
            tabOpen: Boolean(existingTab),
            tabActive: Boolean(existingTab && isTabActive(existingTab)),
          },
        }));
      }
    } catch {}
  };

  const openRightSidebarWithItems = (items, activeId = '', options = {}) => {
    const clean = sanitizeItems(items);
    const normActiveId = normalizeId(activeId);
    pendingCommand = {
      action: 'open',
      items: clean,
      activeId: normActiveId,
      ts: Date.now(),
      ackedByEfficiency: false,
    };
    clearRetryTimers();
    clearSidebarMenuTimers();
    broadcastCompareCommand({ action: 'open', items: clean, activeId: normActiveId });

    const waitForMenuEl = options && options.waitForMenuEl;
    if (waitForMenuEl && isVisibleElement(waitForMenuEl)) {
      let waits = 0;
      const waitUntilMenuClosed = () => {
        if (destroyed || !enabled) return;
        waits += 1;
        if (!isVisibleElement(waitForMenuEl) || waits >= 4) {
          const id = setTimeout(() => {
            if (!destroyed && enabled) {
              focusOrOpenEfficiencySidebarTab(clean, normActiveId);
            }
          }, 15);
          sidebarMenuTimers.push(id);
          return;
        }
        const id = setTimeout(waitUntilMenuClosed, 20);
        sidebarMenuTimers.push(id);
      };
      const id = setTimeout(waitUntilMenuClosed, 20);
      sidebarMenuTimers.push(id);
    } else {
      focusOrOpenEfficiencySidebarTab(clean, normActiveId);
    }

    const retryDelays = [180, 550, 1300];
    for (let i = 0; i < retryDelays.length; i += 1) {
      const id = setTimeout(() => {
        if (destroyed || !enabled) return;
        if (!pendingCommand || pendingCommand.ackedByEfficiency) return;
        if (Date.now() - pendingCommand.ts > 15000) return;
        broadcastCompareCommand({
          action: 'open',
          items: readItems(),
          activeId: pendingCommand.activeId,
        });
      }, retryDelays[i]);
      retryTimers.push(id);
    }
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
      dot.setAttribute('title', entry.enabled ? 'Plotted on Usage Efficiency' : 'In Usage Efficiency (toggled off)');
    }
  };

  const scheduleDecorate = () => {
    if (decorateTimer || !enabled || destroyed) return;
    decorateTimer = setTimeout(() => {
      decorateTimer = 0;
      if (enabled && !destroyed) decorateSidebarDots();
    }, 30);
  };

  const addConversationAndOpen = (meta, options = {}) => {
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
    decorateSidebarDots();
    emitCompareChange(next);
    openRightSidebarWithItems(next, id, options);
    return next;
  };

  const removeConversation = (metaOrId) => {
    const rawId = typeof metaOrId === 'string' ? metaOrId : metaOrId && metaOrId.id;
    const id = normalizeId(rawId);
    if (!id) return readItems();
    const cur = readItems();
    const next = cur.filter((it) => it.id !== id);
    writeItems(next);
    if (pendingCommand) {
      if (next.length === 0) {
        pendingCommand = null;
        clearRetryTimers();
      } else {
        pendingCommand = {
          ...pendingCommand,
          items: next,
          activeId: pendingCommand.activeId === id ? '' : pendingCommand.activeId,
        };
      }
    }
    decorateSidebarDots();
    emitCompareChange(next);
    broadcastCompareCommand({ action: 'sync', items: next });
    try {
      const ov = winOf().__AGUsageMonitorOverlay || G.__AGUsageMonitorOverlay;
      if (ov && typeof ov.syncEfficiencyCompareItems === 'function') {
        ov.syncEfficiencyCompareItems(next);
      }
    } catch {}
    return next;
  };

  const activateTab = () => {
    openRightSidebarWithItems(readItems(), '');
  };

  const deactivateTab = () => {};
  const closeTab = () => {};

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
    btn.setAttribute('aria-checked', isAdded ? 'true' : 'false');
    btn.setAttribute(
      'title',
      isAdded ? 'Remove from Usage Efficiency comparison' : 'Add to Usage Efficiency comparison'
    );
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
      const currentlyAdded = readItems().some((it) => it.id === targetMeta.id);
      closeHostMenu(menuEl);
      if (currentlyAdded) {
        removeConversation(targetMeta.id);
      } else {
        addConversationAndOpen(targetMeta, { waitForMenuEl: menuEl });
      }
    };

    btn.addEventListener('click', triggerAction);
    btn.addEventListener('keydown', (ev) => {
      if (ev && (ev.key === 'Enter' || ev.key === ' ')) triggerAction(ev);
    });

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
    }
  };

  const onStorageSync = (ev) => {
    if (!enabled || destroyed) return;
    if (!ev || ev.key === null || ev.key === STORAGE_KEY) {
      scheduleDecorate();
      broadcastCompareCommand({ action: 'sync', items: readItems() });
    }
  };

  const onWindowMessage = (ev) => {
    if (!enabled || destroyed || !ev) return;
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === MSG_READY || msg.type === MSG_SIDECAR_READY) {
      const hasFreshPending = Boolean(pendingCommand && Date.now() - pendingCommand.ts < 15000);
      if (hasFreshPending || hasStoredKey()) {
        const items = readItems();
        postCommandToTarget(ev.source, {
          type: MSG_COMMAND,
          action: hasFreshPending ? 'open' : 'sync',
          items,
          activeId: hasFreshPending ? pendingCommand.activeId : '',
        });
      } else if (Array.isArray(msg.items) && msg.items.length > 0) {
        const adopted = sanitizeItems(msg.items);
        if (adopted.length > 0) {
          writeItems(adopted);
          decorateSidebarDots();
          emitCompareChange(adopted);
        }
      }
      return;
    }

    if (msg.type === MSG_ACK) {
      if (msg.view === 'efficiency' && pendingCommand) {
        pendingCommand.ackedByEfficiency = true;
        clearRetryTimers();
      }
      return;
    }

    if (msg.type === MSG_SYNC && Array.isArray(msg.items)) {
      const next = sanitizeItems(msg.items);
      writeItems(next);
      decorateSidebarDots();
      emitCompareChange(next);
      broadcastCompareCommand({ action: 'sync', items: next, excludeSource: ev.source });
      return;
    }

    if (msg.type === MSG_OPEN_REQUEST) {
      const next = Array.isArray(msg.items) ? sanitizeItems(msg.items) : readItems();
      if (Array.isArray(msg.items)) {
        writeItems(next);
        decorateSidebarDots();
        emitCompareChange(next);
      }
      openRightSidebarWithItems(next, msg.activeId || '');
    }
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
      W.addEventListener('message', onWindowMessage);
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
    clearRetryTimers();
    clearSidebarMenuTimers();
    pendingCommand = null;
    try { menuObserver && menuObserver.disconnect(); } catch {}
    menuObserver = null;
    const W = winOf();
    if (listenersBound && W && typeof W.removeEventListener === 'function') {
      W.removeEventListener('pointerdown', onPointerCapture, true);
      W.removeEventListener('contextmenu', onPointerCapture, true);
      W.removeEventListener('storage', onStorageSync);
      W.removeEventListener('message', onWindowMessage);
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
    const existingTab = findEfficiencySidebarTab();
    return {
      open: Boolean(existingTab),
      active: Boolean(existingTab && isTabActive(existingTab)),
      activeCount: items.filter((i) => i.enabled).length,
      totalCount: items.length,
    };
  };

  const api = {
    sync,
    destroy,
    getItems: readItems,
    addConversationAndOpen,
    removeConversation,
    activateTab,
    deactivateTab,
    closeTab,
    getTabState,
  };

  G.__agPrismEfficiencyCompare = api;
  const W = winOf();
  if (W && W !== G) W.__agPrismEfficiencyCompare = api;
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
