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
  const CONV_MENU_TEXT_RE = /\b(?:Rename|Pin|Unpin|Fork|Move to Project|Mark Unread|Mark Read|Archive|Unarchive|Delete)\b/i;
  const PROJECT_MENU_TEXT_RE = /\b(?:Rename|Pin|Unpin|New Conversation|Archive|Unarchive|Remove|Delete|Open)\b/i;

  let enabled = false;
  let destroyed = false;
  let listenersBound = false;
  let menuObserver = null;
  let decorateTimer = 0;
  let lastRowCtx = null; // { id, title, workspaceName, ts }
  let lastProjectCtx = null; // { workspaceName, projectKey, ts }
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
  const normalizeProjectKey = (raw) => {
    let clean = String(raw || '').trim().toLowerCase();
    if (clean.startsWith('project:')) clean = clean.slice('project:'.length).trim();
    return clean;
  };
  const makeProjectId = (raw) => {
    const key = normalizeProjectKey(raw);
    return key ? 'project:' + key : '';
  };
  const isProjectItem = (it) =>
    Boolean(it && typeof it === 'object' && (it.kind === 'project' || String(it.id || '').toLowerCase().startsWith('project:')));
  const projectBasename = (raw) => {
    const s = String(raw || '').replace(/\\/g, '/').replace(/\/+$/, '').trim();
    if (!s) return '';
    const parts = s.split('/').filter(Boolean);
    return (parts[parts.length - 1] || s).toLowerCase();
  };
  const matchesProjectItem = (item, target) => {
    if (!isProjectItem(item)) return false;
    const itemKey = normalizeProjectKey(item.projectKey || item.id);
    const targetObj = typeof target === 'string' ? { projectKey: target, workspaceName: target } : (target || {});
    const targetKey = normalizeProjectKey(targetObj.projectKey || targetObj.workspaceKey || targetObj.id || targetObj.workspaceName || targetObj.title);
    if (itemKey && targetKey && itemKey === targetKey) return true;
    const itemBase = projectBasename(item.workspaceName || item.title || itemKey);
    const targetBase = projectBasename(targetObj.workspaceName || targetObj.title || targetKey);
    return Boolean(itemBase && targetBase && itemBase === targetBase);
  };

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
      if (isProjectItem(it)) {
        const pKey = normalizeProjectKey(it.projectKey || it.workspaceKey || it.id || it.workspaceName || it.title);
        if (!pKey) continue;
        const id = 'project:' + pKey;
        if (seen.has(id)) continue;
        seen.add(id);
        const label = String(it.title || it.workspaceName || '').trim() || pKey.split('/').filter(Boolean).pop() || pKey;
        out.push({
          id,
          kind: 'project',
          projectKey: pKey,
          title: label,
          workspaceName: String(it.workspaceName || label).trim(),
          enabled: !it || it.enabled !== false,
          color: it && typeof it.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(it.color)
            ? it.color
            : PALETTE[out.length % PALETTE.length],
        });
      } else {
        const id = normalizeId(it && (it.id || it.cascadeId));
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push({
          id,
          kind: 'conversation',
          title: String((it && it.title) || '').trim() || ('Conversation ' + id.slice(0, 8)),
          workspaceName: String((it && (it.workspaceName || it.project)) || '').trim(),
          enabled: !it || it.enabled !== false,
          color: it && typeof it.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(it.color)
            ? it.color
            : PALETTE[out.length % PALETTE.length],
        });
      }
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

  const isCloseButtonAlive = (el) => {
    if (!el || isOwnInjectedElement(el) || el.hidden === true || el.isConnected === false) {
      return false;
    }
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
    const st = el.style;
    if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
    return true;
  };

  const doesCloseLabelMatchEfficiency = (rawLabel) => {
    const norm = normalizeLabel(rawLabel);
    if (!norm || !/\bclose\b/i.test(norm)) return false;
    const stripped = norm
      .replace(/^\s*close\s+/i, '')
      .replace(/\s+close\s*$/i, '')
      .replace(/\s+tab\s*$/i, '')
      .trim();
    return Boolean(stripped && EFFICIENCY_TAB_LABEL_RE.test(stripped));
  };

  const isLikelyTabCloseControl = (el) => {
    if (!el || !isCloseButtonAlive(el)) return false;
    if (
      (el.getAttribute && el.getAttribute('role') === 'tab') ||
      (el.classList && el.classList.contains('agy-aux-tab'))
    ) {
      return false;
    }
    const label = normalizeLabel(
      `${(el.getAttribute && el.getAttribute('aria-label')) || ''} ${(el.getAttribute && el.getAttribute('title')) || ''} ${(el.getAttribute && el.getAttribute('data-testid')) || ''} ${el.textContent || ''}`
    );
    if (/\b(?:close|dismiss|remove)\b|[×✕✖]/i.test(label)) return true;
    if (!label && el.querySelector && el.querySelector('svg')) return true;
    return false;
  };

  const findEfficiencySidebarCloseButton = () => {
    const D = docOf();
    if (!D || typeof D.querySelectorAll !== 'function') return null;
    try {
      const auxSplit = D.querySelector && D.querySelector('[data-testid="aux-pane-split"]');
      const scopedBtns =
        auxSplit && typeof auxSplit.querySelectorAll === 'function'
          ? Array.from(auxSplit.querySelectorAll('button, [role="button"]'))
          : [];
      const docBtns = Array.from(D.querySelectorAll('button, [role="button"]'));
      const allBtns = scopedBtns.length > 0 ? [...scopedBtns, ...docBtns] : docBtns;
      const seen = new Set();
      for (const btn of allBtns) {
        if (!btn || seen.has(btn)) continue;
        seen.add(btn);
        if (!isCloseButtonAlive(btn)) continue;
        const aria = (btn.getAttribute && btn.getAttribute('aria-label')) || '';
        const title = (btn.getAttribute && btn.getAttribute('title')) || '';
        if (doesCloseLabelMatchEfficiency(aria) || doesCloseLabelMatchEfficiency(title)) {
          return btn;
        }
      }

      const tab = findEfficiencySidebarTab();
      if (tab) {
        if (typeof tab.querySelectorAll === 'function') {
          const innerBtns = Array.from(tab.querySelectorAll('button, [role="button"]'));
          for (const btn of innerBtns) {
            if (btn !== tab && isLikelyTabCloseControl(btn)) return btn;
          }
        }
        const wrapper = tab.parentElement;
        if (wrapper && typeof wrapper.querySelectorAll === 'function') {
          const tabsInWrapper = wrapper.querySelectorAll('.agy-aux-tab, [role="tab"]');
          if (tabsInWrapper.length <= 1) {
            const sibBtns = Array.from(wrapper.querySelectorAll('button, [role="button"]'));
            for (const btn of sibBtns) {
              if (btn !== tab && isLikelyTabCloseControl(btn)) return btn;
            }
          }
        }
      }
    } catch {}
    return null;
  };

  const executeCloseEfficiencySidebarTab = () => {
    const ov = winOf().__AGUsageMonitorOverlay || G.__AGUsageMonitorOverlay;
    if (ov && typeof ov.closeEfficiencyComparison === 'function') {
      try {
        if (ov.closeEfficiencyComparison()) {
          return true;
        }
      } catch {}
    }

    const closeBtn = findEfficiencySidebarCloseButton();
    if (closeBtn) {
      triggerElementClick(closeBtn);
      return true;
    }

    const tab = findEfficiencySidebarTab();
    if (!tab) return false;
    try {
      const MouseEvt = G.MouseEvent || G.Event;
      if (typeof tab.dispatchEvent === 'function' && typeof MouseEvt === 'function') {
        tab.dispatchEvent(new MouseEvt('mouseenter', { bubbles: false }));
        tab.dispatchEvent(new MouseEvt('mouseover', { bubbles: true }));
      }
    } catch {}
    const hoveredClose = findEfficiencySidebarCloseButton();
    if (hoveredClose) {
      triggerElementClick(hoveredClose);
      return true;
    }
    const id = setTimeout(() => {
      if (destroyed || !enabled) return;
      const delayedClose = findEfficiencySidebarCloseButton();
      if (delayedClose) triggerElementClick(delayedClose);
    }, 35);
    sidebarMenuTimers.push(id);
    return true;
  };

  const closeEfficiencySidebarTab = (options = {}) => {
    pendingCommand = null;
    clearRetryTimers();
    clearSidebarMenuTimers();
    const waitForMenuEl = options && options.waitForMenuEl;
    if (waitForMenuEl && isVisibleElement(waitForMenuEl)) {
      let waits = 0;
      const waitUntilMenuClosed = () => {
        if (destroyed || !enabled) return;
        waits += 1;
        if (!isVisibleElement(waitForMenuEl) || waits >= 4) {
          const id = setTimeout(() => {
            if (!destroyed && enabled && readItems().length === 0) {
              executeCloseEfficiencySidebarTab();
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
      return true;
    }
    return executeCloseEfficiencySidebarTab();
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

  const resolveFramePostOrigin = (frameEl, fallbackOrigin = '') => {
    const raw = String(frameEl?.getAttribute?.('src') ?? frameEl?.src ?? fallbackOrigin ?? '').trim();
    if (!raw || /^(?:plugin|vscode-webview):\/\//i.test(raw) || raw === 'null') return '*';
    const m = /^(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?)(?:[/?#]|$)/i.exec(raw);
    return m ? m[1] : null;
  };

  const postCommandToTarget = (targetWin, payload, targetOrigin = '*') => {
    if (!targetWin || typeof targetWin.postMessage !== 'function' || !targetOrigin) return false;
    try {
      targetWin.postMessage(payload, targetOrigin);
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
      const targetOrigin = resolveFramePostOrigin(frames[i]);
      if (!targetOrigin) continue;
      if (postCommandToTarget(cw, payload, targetOrigin)) sent += 1;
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

  let cachedHostStore = null;

  const findReactFiber = (el) => {
    if (!el || typeof el !== 'object') return null;
    try {
      const keys = Object.keys(el);
      for (let i = 0; i < keys.length; i += 1) {
        if (keys[i].startsWith('__reactFiber$')) return el[keys[i]];
      }
    } catch {}
    return null;
  };

  const getHostStore = (hintEl = null) => {
    if (cachedHostStore && typeof cachedHostStore.getState === 'function') return cachedHostStore;
    const D = docOf();
    const anchors = [];
    if (hintEl) anchors.push(hintEl);
    if (D && typeof D.querySelectorAll === 'function') {
      const list = D.querySelectorAll(
        '[data-testid="conversation-row-sidebar"], [data-testid="sidebar-split"], [data-testid="conversation-view"], [data-testid="agent-input-box"], [data-testid="home-greeting"]'
      );
      for (let i = 0; i < list.length; i += 1) anchors.push(list[i]);
    }
    for (let i = 0; i < anchors.length; i += 1) {
      for (let f = findReactFiber(anchors[i]), d = 0; f && d < 80; f = f.return, d += 1) {
        const p = f.memoizedProps;
        if (p && p.store && typeof p.store.getState === 'function') {
          cachedHostStore = p.store;
          return cachedHostStore;
        }
        for (let dep = f.dependencies && f.dependencies.firstContext; dep; dep = dep.next) {
          const v = dep.memoizedValue;
          if (v && v.store && typeof v.store.getState === 'function') {
            cachedHostStore = v.store;
            return cachedHostStore;
          }
        }
      }
    }
    return null;
  };

  const extractWorkspaceNameFromSummary = (id, hintEl = null) => {
    if (!id) return '';
    try {
      const st = getHostStore(hintEl)?.getState?.();
      const sums = st?.trajectorySummaries?.summaries || st?.cascadeTrajectorySummaries || null;
      if (!sums || typeof sums !== 'object') return '';
      const entry = sums[id] || sums[id.toUpperCase()] || null;
      const sum = entry?.summary || entry;
      if (!sum || typeof sum !== 'object') return '';
      const ws = (Array.isArray(sum.workspaces) && sum.workspaces[0]) || sum.workspace || null;
      const rawUri = String(ws?.workspaceFolderAbsoluteUri || ws?.rootUri || sum.workspacePath || '').trim();
      if (rawUri) {
        const seg = rawUri.split(/[\\/]/).filter(Boolean).pop() || '';
        if (seg) {
          try { return decodeURIComponent(seg); } catch { return seg; }
        }
      }
      const fallbackLabel = String(ws?.displayName || ws?.name || sum.workspaceName || sum.projectName || '')
        .replace(/\s+/g, ' ')
        .trim();
      return fallbackLabel;
    } catch {
      return '';
    }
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

    const workspaceHdr = findProjectHeaderForRow(row);
    const workspaceName =
      (workspaceHdr ? extractProjectHeaderName(workspaceHdr) : '') ||
      extractWorkspaceNameFromSummary(id, row);

    return { id, title: title || ('Conversation ' + id.slice(0, 8)), workspaceName };
  };

  const getValidRect = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    try {
      const r = el.getBoundingClientRect();
      if (!r) return null;
      if (Number(r.height) > 0 || Number(r.width) > 0 || Number(r.top) > 0) return r;
    } catch {}
    return null;
  };

  const findPrecedingProjectHeaderInScope = (scope, row) => {
    if (!scope || !row || typeof scope.querySelectorAll !== 'function') return null;
    const hdrs = Array.from(scope.querySelectorAll('[data-testid="project-header"]')).filter(
      (h) => h && !h.contains(row)
    );
    if (hdrs.length === 0) return null;
    if (hdrs.length === 1) return hdrs[0];

    // Prefer visual vertical ordering in real browsers (handles virtualized / flat lists accurately).
    const rowRect = getValidRect(row);
    if (rowRect) {
      let bestHdr = null;
      let bestTop = -Infinity;
      let anyRect = false;
      for (let i = 0; i < hdrs.length; i += 1) {
        const hRect = getValidRect(hdrs[i]);
        if (!hRect) continue;
        anyRect = true;
        if (hRect.top <= rowRect.top + 4 && hRect.top >= bestTop) {
          bestTop = hRect.top;
          bestHdr = hdrs[i];
        }
      }
      if (bestHdr) return bestHdr;
      if (anyRect) return null;
    }

    // Document-order fallback (works in JSDOM / mock DOMs without layout metrics).
    const nodes = Array.from(
      scope.querySelectorAll(
        '[data-testid="project-header"], [data-testid="pinned-section-header"], [data-testid="section-header"], [data-testid="session-status-group-toggle"], [data-testid="conversation-row-sidebar"]'
      )
    );
    let lastHdr = null;
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (node === row) return lastHdr;
      const tid = node.getAttribute && node.getAttribute('data-testid');
      if (tid === 'project-header') {
        lastHdr = node;
      } else if (tid === 'pinned-section-header' || tid === 'section-header' || tid === 'session-status-group-toggle') {
        lastHdr = null;
      }
    }
    if (typeof row.compareDocumentPosition === 'function') {
      let preceding = null;
      for (let i = 0; i < hdrs.length; i += 1) {
        if ((hdrs[i].compareDocumentPosition(row) & 4) !== 0) {
          preceding = hdrs[i];
        }
      }
      if (preceding) return preceding;
    }
    return null;
  };

  const findProjectHeaderForRow = (row) => {
    if (!row) return null;
    if (
      row.closest &&
      row.closest('[data-testid="session-status-group"], [data-testid="session-status-group-list"]')
    ) {
      return null;
    }
    const D = docOf();
    try {
      let p = row.parentElement;
      for (let i = 0; i < 6 && p && p !== (D && D.body) && p !== (D && D.documentElement); i += 1) {
        if (typeof p.querySelectorAll === 'function') {
          if (p.querySelector && p.querySelector('[data-testid="pinned-section-header"]')) {
            // Stop at a container holding the pinned section so pinned rows don't grab a project header.
            if (p.querySelectorAll('[data-testid="project-header"]').length === 0) return null;
          }
          const hdrs = p.querySelectorAll('[data-testid="project-header"]');
          if (hdrs.length === 1) {
            if (!hdrs[0].contains(row)) return hdrs[0];
          } else if (hdrs.length > 1) {
            return findPrecedingProjectHeaderInScope(p, row);
          }
        }
        p = p.parentElement;
      }
      const sidebar = (D && D.querySelector && D.querySelector('[data-testid="sidebar-split"]')) || D;
      return findPrecedingProjectHeaderInScope(sidebar, row);
    } catch {}
    return null;
  };

  const findConversationRowNearTarget = (rawTarget) => {
    const targetEl = rawTarget && rawTarget.nodeType !== 1 ? rawTarget.parentElement : rawTarget;
    if (!targetEl || targetEl.nodeType !== 1) return null;
    const direct = targetEl.closest && targetEl.closest('[data-testid="conversation-row-sidebar"]');
    if (direct) return direct;
    const D = docOf();
    let p = targetEl.parentElement;
    for (let i = 0; i < 3 && p && p !== (D && D.body) && p !== (D && D.documentElement); i += 1) {
      if (typeof p.querySelectorAll === 'function') {
        if (p.querySelectorAll('[data-testid="project-header"]').length > 0) break;
        const rows = p.querySelectorAll('[data-testid="conversation-row-sidebar"]');
        if (rows.length > 1) break;
        if (rows.length === 1) return rows[0];
      }
      p = p.parentElement;
    }
    return null;
  };

  const findProjectHeaderNearTarget = (rawTarget) => {
    const targetEl = rawTarget && rawTarget.nodeType !== 1 ? rawTarget.parentElement : rawTarget;
    if (!targetEl || targetEl.nodeType !== 1) return null;
    if (targetEl.closest && targetEl.closest('[data-testid="conversation-row-sidebar"]')) return null;
    const direct = targetEl.closest && targetEl.closest('[data-testid="project-header"]');
    if (direct) return direct;
    const headerContainer = targetEl.closest && targetEl.closest('[data-testid="project-header-container"]');
    if (headerContainer && typeof headerContainer.querySelector === 'function') {
      const containerHdr = headerContainer.querySelector('[data-testid="project-header"]');
      if (containerHdr) return containerHdr;
    }
    const D = docOf();
    let p = targetEl.parentElement;
    for (let i = 0; i < 4 && p && p !== (D && D.body) && p !== (D && D.documentElement); i += 1) {
      if (p.getAttribute && p.getAttribute('data-testid') === 'sidebar-split') break;
      if (typeof p.querySelectorAll === 'function') {
        const hdrs = p.querySelectorAll('[data-testid="project-header"]');
        if (hdrs.length > 1) break;
        if (hdrs.length === 1) {
          const hdr = hdrs[0];
          const convs = p.querySelectorAll('[data-testid="conversation-row-sidebar"]');
          if (convs.length === 0) return hdr;
          // If the wrapper also holds conversation rows, only match if target is adjacent to
          // or horizontally aligned with the project header (e.g. a sibling "..." menu button).
          const prevSib = hdr.previousElementSibling;
          const nextSib = hdr.nextElementSibling;
          if (
            (prevSib && (prevSib === targetEl || (prevSib.contains && prevSib.contains(targetEl)))) ||
            (nextSib && (nextSib === targetEl || (nextSib.contains && nextSib.contains(targetEl))))
          ) {
            return hdr;
          }
          const tRect = getValidRect(targetEl);
          const hRect = getValidRect(hdr);
          if (tRect && hRect && Math.abs(tRect.top - hRect.top) <= 28) {
            return hdr;
          }
          break;
        }
      }
      p = p.parentElement;
    }
    return null;
  };

  const extractProjectHeaderName = (hdr) => {
    if (!hdr) return '';
    try {
      const dataLabel = String((hdr.getAttribute && hdr.getAttribute('data-project-label')) || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (dataLabel) return dataLabel;
    } catch {}
    try {
      const span =
        hdr.querySelector &&
        (hdr.querySelector('.truncate') ||
          hdr.querySelector(
            'span:not(.ag-eff-compare-dot):not([data-testid="project-header-icon"]):not([data-testid="project-header-badge"])'
          ));
      const spanTxt = String((span && span.textContent) || '').replace(/\s+/g, ' ').trim();
      if (spanTxt) return spanTxt;
    } catch {}
    return String(hdr.textContent || '').replace(/\s+/g, ' ').trim().split('\n')[0].trim();
  };

  const extractProjectHeaderMeta = (hdr) => {
    const workspaceName = extractProjectHeaderName(hdr);
    if (!workspaceName) return null;
    const projectIcon = String((hdr && hdr.getAttribute && hdr.getAttribute('data-project-icon')) || '')
      .trim()
      .toLowerCase();
    const locationId = String((hdr && hdr.getAttribute && hdr.getAttribute('data-location-id')) || '').trim();
    return {
      workspaceName,
      projectKey: normalizeProjectKey(workspaceName),
      isCloud: projectIcon === 'cloud',
      projectIcon,
      locationId,
    };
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

  const makeProjectTrendSvg = () => {
    const D = docOf();
    if (!D || typeof D.createElementNS !== 'function') return null;
    const svg = D.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.4');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const folder = D.createElementNS(SVG_NS, 'path');
    folder.setAttribute('d', 'M2 4.5a1.2 1.2 0 0 1 1.2-1.2h3l1.3 1.4h5.3A1.2 1.2 0 0 1 14 5.9v5.9A1.2 1.2 0 0 1 12.8 13H3.2A1.2 1.2 0 0 1 2 11.8z');
    const trend = D.createElementNS(SVG_NS, 'path');
    trend.setAttribute('d', 'M4.5 10.5l2.2-2.2 1.8 1.4 3-3');
    svg.appendChild(folder);
    svg.appendChild(trend);
    return svg;
  };

  const decorateSidebarDots = () => {
    const D = docOf();
    if (!D || typeof D.querySelectorAll !== 'function') return;
    const items = readItems();
    const convMap = new Map();
    const projectItems = [];
    for (let i = 0; i < items.length; i += 1) {
      if (isProjectItem(items[i])) projectItems.push(items[i]);
      else convMap.set(items[i].id, items[i]);
    }

    const rows = D.querySelectorAll('[data-testid="conversation-row-sidebar"]');
    for (const row of rows) {
      const meta = extractRowMeta(row);
      const cid = meta ? meta.id : '';
      const entry = cid ? convMap.get(cid) : null;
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

    const headers = D.querySelectorAll('[data-testid="project-header"]');
    for (const hdr of headers) {
      const pMeta = extractProjectHeaderMeta(hdr);
      const entry = pMeta
        ? projectItems.find((it) => matchesProjectItem(it, pMeta))
        : null;
      let dot = hdr.querySelector && hdr.querySelector('.ag-eff-compare-dot');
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
        hdr.appendChild(dot);
      }
      const nextState = entry.enabled ? 'on' : 'off';
      if (dot.getAttribute('data-eff-state') !== nextState) {
        dot.setAttribute('data-eff-state', nextState);
      }
      dot.style && dot.style.setProperty && dot.style.setProperty('--ag-eff-dot-color', entry.color);
      dot.setAttribute(
        'title',
        entry.enabled ? 'Project plotted on Usage Efficiency' : 'Project in Usage Efficiency (toggled off)'
      );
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
          kind: 'conversation',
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

  const addProjectAndOpen = (meta, options = {}) => {
    const metaObj = typeof meta === 'string' ? { workspaceName: meta, projectKey: meta } : (meta || {});
    const pKey = normalizeProjectKey(metaObj.projectKey || metaObj.workspaceKey || metaObj.id || metaObj.workspaceName || metaObj.title);
    if (!pKey) return readItems();
    const id = makeProjectId(pKey);
    const label = String(metaObj.title || metaObj.workspaceName || '').trim() || pKey.split('/').filter(Boolean).pop() || pKey;
    const cur = readItems();
    const existingIdx = cur.findIndex((it) => matchesProjectItem(it, { projectKey: pKey, workspaceName: label, title: label }));
    let next;
    let activeId = id;
    if (existingIdx >= 0) {
      const existing = cur[existingIdx];
      activeId = existing.id;
      next = cur.map((it, idx) =>
        idx === existingIdx
          ? {
              ...it,
              kind: 'project',
              enabled: true,
              title: label || it.title,
              workspaceName: label || it.workspaceName,
            }
          : it
      );
    } else {
      next = [
        ...cur.slice(0, 11),
        {
          id,
          kind: 'project',
          projectKey: pKey,
          title: label,
          workspaceName: label,
          enabled: true,
          color: pickNextColor(cur),
        },
      ];
    }
    writeItems(next);
    decorateSidebarDots();
    emitCompareChange(next);
    openRightSidebarWithItems(next, activeId, options);
    return next;
  };

  const finalizeAfterRemoval = (cur, next, removedId, options = {}) => {
    const hadItems = cur.length > 0;
    writeItems(next);
    if (pendingCommand) {
      if (next.length === 0) {
        pendingCommand = null;
        clearRetryTimers();
      } else {
        pendingCommand = {
          ...pendingCommand,
          items: next,
          activeId: pendingCommand.activeId === removedId ? '' : pendingCommand.activeId,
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
    if (hadItems && next.length === 0) {
      closeEfficiencySidebarTab(options);
    }
    return next;
  };

  const removeConversation = (metaOrId, options = {}) => {
    const rawId = typeof metaOrId === 'string' ? metaOrId : metaOrId && metaOrId.id;
    const id = normalizeId(rawId);
    if (!id) return readItems();
    const cur = readItems();
    const next = cur.filter((it) => it.id !== id);
    return finalizeAfterRemoval(cur, next, id, options);
  };

  const removeProject = (metaOrKey, options = {}) => {
    const cur = readItems();
    const matched = cur.find((it) => matchesProjectItem(it, metaOrKey));
    if (!matched) return cur;
    const next = cur.filter((it) => !matchesProjectItem(it, metaOrKey));
    return finalizeAfterRemoval(cur, next, matched.id, options);
  };

  const activateTab = () => {
    openRightSidebarWithItems(readItems(), '');
  };

  const deactivateTab = () => {};
  const closeTab = () => closeEfficiencySidebarTab();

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

  const findOpenMenuTrigger = (menuEl) => {
    const D = docOf();
    if (!D || typeof D.querySelector !== 'function') return null;
    try {
      const menuId = menuEl && menuEl.getAttribute && menuEl.getAttribute('id');
      if (menuId) {
        const escaped = menuId.replace(/["\\]/g, '\\$&');
        const ctrl = D.querySelector(`[aria-controls="${escaped}"]`);
        if (ctrl) return ctrl;
      }
      const trigger =
        D.querySelector('[aria-haspopup="menu"][aria-expanded="true"]') ||
        D.querySelector('[aria-haspopup="menu"][data-state="open"]');
      if (trigger) return trigger;
    } catch {}
    return null;
  };

  const resolveMenuTargetMeta = (menuEl) => {
    if (lastRowCtx && Date.now() - lastRowCtx.ts < 3000) {
      return lastRowCtx;
    }
    const D = docOf();
    if (!D || typeof D.querySelector !== 'function') return null;
    const trigger = findOpenMenuTrigger(menuEl);
    const triggerRow = trigger ? findConversationRowNearTarget(trigger) : null;
    const activeRow = !triggerRow && D.activeElement ? findConversationRowNearTarget(D.activeElement) : null;
    const expandedRow =
      triggerRow ||
      activeRow ||
      D.querySelector('[data-testid="conversation-row-sidebar"][aria-haspopup="menu"][aria-expanded="true"]') ||
      D.querySelector('[data-testid="conversation-row-sidebar"][data-state="open"]') ||
      D.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
    const meta = expandedRow ? extractRowMeta(expandedRow) : null;
    if (meta) return { ...meta, ts: Date.now() };
    if (
      !(lastProjectCtx && Date.now() - lastProjectCtx.ts < 3000) &&
      menuEl &&
      CONV_MENU_TEXT_RE.test(String(menuEl.textContent || ''))
    ) {
      const m = String((winOf().location && winOf().location.pathname) || '').match(/\/c\/([a-f0-9-]{36})/i);
      if (m) return { id: m[1].toLowerCase(), title: '', workspaceName: '', ts: Date.now() };
    }
    return null;
  };

  const resolveProjectMenuTargetMeta = (menuEl) => {
    if (lastProjectCtx && Date.now() - lastProjectCtx.ts < 3000) {
      return lastProjectCtx;
    }
    const D = docOf();
    if (!D || typeof D.querySelector !== 'function') return null;
    // Never match plain [data-testid="project-header"][aria-expanded="true"], because every
    // expanded project folder in the sidebar carries aria-expanded="true" and would always
    // resolve to the very first project at the top of the list.
    const trigger = findOpenMenuTrigger(menuEl);
    const triggerHdr = trigger ? findProjectHeaderNearTarget(trigger) : null;
    const activeHdr = !triggerHdr && D.activeElement ? findProjectHeaderNearTarget(D.activeElement) : null;
    const openHdr =
      triggerHdr ||
      activeHdr ||
      D.querySelector('[data-testid="project-header"][aria-haspopup="menu"][aria-expanded="true"]') ||
      D.querySelector('[data-testid="project-header"][aria-haspopup="menu"][data-state="open"]');
    const meta = openHdr ? extractProjectHeaderMeta(openHdr) : null;
    return meta ? { ...meta, ts: Date.now() } : null;
  };

  const buildEffMenuItem = ({ label, title, isAdded, iconSvg, kind, attrName, attrValue, onTrigger }) => {
    const D = docOf();
    const btn = D.createElement('div');
    btn.className = 'ag-eff-menu-item';
    btn.setAttribute('role', 'menuitem');
    btn.setAttribute('tabindex', '0');
    btn.setAttribute('data-ag-owned', '1');
    if (kind) btn.setAttribute('data-eff-kind', kind);
    if (attrName && attrValue) btn.setAttribute(attrName, attrValue);
    btn.setAttribute('aria-checked', isAdded ? 'true' : 'false');
    btn.setAttribute('title', title);
    if (isAdded) btn.setAttribute('data-eff-added', '1');

    if (iconSvg) btn.appendChild(iconSvg);

    const lbl = D.createElement('span');
    lbl.className = 'ag-eff-menu-label';
    lbl.textContent = label;
    btn.appendChild(lbl);

    if (isAdded) {
      const chk = D.createElement('span');
      chk.className = 'ag-eff-menu-check';
      chk.textContent = '✓';
      btn.appendChild(chk);
    }

    const handleTrigger = (ev) => {
      ev && ev.preventDefault && ev.preventDefault();
      ev && ev.stopPropagation && ev.stopPropagation();
      ev && ev.stopImmediatePropagation && ev.stopImmediatePropagation();
      onTrigger();
    };
    btn.addEventListener('click', handleTrigger);
    btn.addEventListener('keydown', (ev) => {
      if (ev && (ev.key === 'Enter' || ev.key === ' ')) handleTrigger(ev);
    });
    return btn;
  };

  const injectIntoMenu = (menuEl) => {
    const D = docOf();
    if (!D || !menuEl || menuEl.nodeType !== 1) return;
    if (menuEl.getAttribute('data-ag-eff-injected') === '1') return;
    if (menuEl.closest && menuEl.closest('.ag-cs-ctx-menu, .ag-cs-diff-ctx-menu, [data-testid="model-selector-panel"], #ag-usage-monitor-portal')) return;
    if (menuEl.matches && menuEl.matches('[data-testid="context-menu-submenu-popup"]')) return;

    const menuText = String(menuEl.textContent || '');
    const isFreshRowCtx = Boolean(lastRowCtx && Date.now() - lastRowCtx.ts < 3000);
    const isFreshProjCtx = Boolean(lastProjectCtx && Date.now() - lastProjectCtx.ts < 3000);

    const targetMeta =
      !isFreshProjCtx && (isFreshRowCtx || CONV_MENU_TEXT_RE.test(menuText))
        ? resolveMenuTargetMeta(menuEl)
        : null;
    const projectMeta =
      !targetMeta && (isFreshProjCtx || PROJECT_MENU_TEXT_RE.test(menuText))
        ? resolveProjectMenuTargetMeta(menuEl)
        : null;

    if ((!targetMeta || !targetMeta.id) && (!projectMeta || !projectMeta.projectKey)) return;

    menuEl.setAttribute('data-ag-eff-injected', '1');

    const items = readItems();
    const nodesToInsert = [];

    const sep = D.createElement('div');
    sep.className = 'ag-eff-menu-sep';
    sep.setAttribute('role', 'separator');
    sep.setAttribute('data-ag-owned', '1');
    nodesToInsert.push(sep);

    if (targetMeta && targetMeta.id) {
      const isAdded = items.some((it) => !isProjectItem(it) && it.id === targetMeta.id);
      nodesToInsert.push(
        buildEffMenuItem({
          label: 'Usage efficiency',
          title: isAdded
            ? 'Remove from Usage Efficiency comparison'
            : 'Add to Usage Efficiency comparison',
          isAdded,
          iconSvg: makeTrendSvg(),
          kind: 'conversation',
          attrName: 'data-ag-eff-cid',
          attrValue: targetMeta.id,
          onTrigger: () => {
            const currentlyAdded = readItems().some(
              (it) => !isProjectItem(it) && it.id === targetMeta.id
            );
            closeHostMenu(menuEl);
            if (currentlyAdded) {
              removeConversation(targetMeta.id, { waitForMenuEl: menuEl });
            } else {
              addConversationAndOpen(targetMeta, { waitForMenuEl: menuEl });
            }
          },
        })
      );

      if (targetMeta.workspaceName) {
        const pMeta = {
          workspaceName: targetMeta.workspaceName,
          projectKey: normalizeProjectKey(targetMeta.workspaceName),
        };
        const isProjAdded = items.some((it) => matchesProjectItem(it, pMeta));
        nodesToInsert.push(
          buildEffMenuItem({
            label: 'Project efficiency',
            title: isProjAdded
              ? `Remove project "${pMeta.workspaceName}" from Usage Efficiency`
              : `Compare whole project "${pMeta.workspaceName}" over time`,
            isAdded: isProjAdded,
            iconSvg: makeProjectTrendSvg(),
            kind: 'project',
            attrName: 'data-ag-eff-project',
            attrValue: pMeta.projectKey,
            onTrigger: () => {
              const currentlyAdded = readItems().some((it) => matchesProjectItem(it, pMeta));
              closeHostMenu(menuEl);
              if (currentlyAdded) {
                removeProject(pMeta, { waitForMenuEl: menuEl });
              } else {
                addProjectAndOpen(pMeta, { waitForMenuEl: menuEl });
              }
            },
          })
        );
      }
    } else if (projectMeta && projectMeta.projectKey) {
      const isProjAdded = items.some((it) => matchesProjectItem(it, projectMeta));
      nodesToInsert.push(
        buildEffMenuItem({
          label: 'Project efficiency',
          title: isProjAdded
            ? `Remove project "${projectMeta.workspaceName}" from Usage Efficiency`
            : `Compare whole project "${projectMeta.workspaceName}" over time`,
          isAdded: isProjAdded,
          iconSvg: makeProjectTrendSvg(),
          kind: 'project',
          attrName: 'data-ag-eff-project',
          attrValue: projectMeta.projectKey,
          onTrigger: () => {
            const currentlyAdded = readItems().some((it) => matchesProjectItem(it, projectMeta));
            closeHostMenu(menuEl);
            if (currentlyAdded) {
              removeProject(projectMeta, { waitForMenuEl: menuEl });
            } else {
              addProjectAndOpen(projectMeta, { waitForMenuEl: menuEl });
            }
          },
        })
      );
    }

    const menuItems = menuEl.querySelectorAll ? menuEl.querySelectorAll('[role="menuitem"]') : [];
    let anchor = null;
    for (const mi of menuItems) {
      if (/\b(?:Copy|Archive|Remove|Delete)\b/i.test(String(mi.textContent || ''))) {
        anchor = mi;
        break;
      }
    }
    if (anchor && anchor.parentElement === menuEl) {
      for (let i = 0; i < nodesToInsert.length; i += 1) {
        menuEl.insertBefore(nodesToInsert[i], anchor);
      }
    } else {
      for (let i = 0; i < nodesToInsert.length; i += 1) {
        menuEl.appendChild(nodesToInsert[i]);
      }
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
    const row = findConversationRowNearTarget(t);
    if (row) {
      const meta = extractRowMeta(row);
      if (meta) {
        lastRowCtx = { ...meta, ts: Date.now() };
        lastProjectCtx = null;
      }
      return;
    }
    const projHdr = findProjectHeaderNearTarget(t);
    if (projHdr) {
      const pMeta = extractProjectHeaderMeta(projHdr);
      if (pMeta) {
        lastProjectCtx = { ...pMeta, ts: Date.now() };
        lastRowCtx = null;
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
    if (
      ev?.origin &&
      !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(ev.origin) &&
      !/^(?:plugin|vscode-webview|vscode-file):\/\//i.test(ev.origin) &&
      ev.origin !== 'null'
    ) {
      return;
    }

    if (msg.type === MSG_READY || msg.type === MSG_SIDECAR_READY) {
      const hasFreshPending = Boolean(pendingCommand && Date.now() - pendingCommand.ts < 15000);
      if (hasFreshPending || hasStoredKey()) {
        const items = readItems();
        const replyOrigin = resolveFramePostOrigin(null, ev?.origin);
        postCommandToTarget(
          ev.source,
          {
            type: MSG_COMMAND,
            action: hasFreshPending ? 'open' : 'sync',
            items,
            activeId: hasFreshPending ? pendingCommand.activeId : '',
          },
          replyOrigin || '*'
        );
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
      const prevCount = readItems().length;
      const next = sanitizeItems(msg.items);
      writeItems(next);
      decorateSidebarDots();
      emitCompareChange(next);
      broadcastCompareCommand({ action: 'sync', items: next, excludeSource: ev.source });
      if ((prevCount > 0 || msg.autoClose === true) && next.length === 0) {
        closeEfficiencySidebarTab();
      }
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
      let cachedConvView = null;
      menuObserver = new G.MutationObserver((muts) => {
        if (!enabled || destroyed) return;
        let sawSidebarMut = false;
        if (!cachedConvView || cachedConvView.isConnected === false) {
          cachedConvView = D.querySelector ? D.querySelector('[data-testid="conversation-view"]') : null;
        }
        const convView = cachedConvView;
        for (let i = 0; i < muts.length; i += 1) {
          const mut = muts[i];
          const target = mut.target;
          if (target && target.nodeType === 1) {
            if (target.getAttribute && target.getAttribute('data-ag-owned') === '1') continue;
            if (convView && (target === convView || (convView.contains && convView.contains(target)))) continue;
          }
          if (mut.addedNodes) {
            for (let j = 0; j < mut.addedNodes.length; j += 1) {
              const n = mut.addedNodes[j];
              if (!n || n.nodeType !== 1) continue;
              if (n.getAttribute && n.getAttribute('data-ag-owned') === '1') continue;
              if (n.getAttribute && n.getAttribute('data-testid') === 'conversation-view') {
                cachedConvView = n;
                continue;
              }
              scanMenusInNode(n);
              if (
                !sawSidebarMut &&
                ((n.matches && n.matches('[data-testid="conversation-row-sidebar"], [data-testid="project-header"]')) ||
                  (n.querySelector && n.querySelector('[data-testid="conversation-row-sidebar"], [data-testid="project-header"]')))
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
    addProjectAndOpen,
    removeConversation,
    removeProject,
    activateTab,
    deactivateTab,
    closeTab,
    getTabState,
  };

  G.__agPrismEfficiencyCompare = api;
  const W = winOf();
  if (W && W !== G) W.__agPrismEfficiencyCompare = api;
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
