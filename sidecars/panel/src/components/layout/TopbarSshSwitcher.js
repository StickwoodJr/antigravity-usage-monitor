/**
 * @fileoverview Native-parity Topbar SSH Machine Switcher.
 *
 * Mirrors Antigravity's native sidebar SSH switcher (`[data-testid="ssh-machine-switcher"]`
 * + `tHe` select popup) in Light DOM so it inherits the exact host Tailwind and Obsidian
 * Prism styling, exposes the identical "Connected to <host>" status, "Switch To -> This
 * Computer" (`window.sshRemote.openLocalWindow`), and "Stop SSH Server…"
 * (`window.sshRemote.stopServer`) actions, and is ONLY shown when the left sidebar (and its
 * native SSH indicator) is not visible on screen.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

export const SSH_BADGE_HOST_ID = 'ag-usage-monitor-ssh-badge';
export const SSH_BADGE_BTN_ID = 'ag-usage-monitor-ssh-badge-btn';
export const SSH_MENU_ID = 'ag-usage-monitor-ssh-menu';
export const TITLEBAR_CLEAN_STYLE_ID = 'ag-usage-monitor-titlebar-clean-css';

// Exact Material Symbols SVG path definitions used by Antigravity's native `Px` icon renderer
const NATIVE_SSH_ICON_PATHS = Object.freeze({
  terminal:
    'M172.31-180Q142-180 121-201t-21-51.31V-707.69Q100-738 121-759t51.31-21H787.69Q818-780 839-759t21,51.31v455.38Q860-222 839-201t-51.31,21H172.31Zm0-60H787.69q4.62,0 8.46-3.85t3.85-8.46V-640H160v387.69q0,4.62 3.85,8.46t8.46,3.85ZM300-294.23L258.23-336l103-104l-104-104L300-585.77L445.77-440L300-294.23ZM490-290v-60H710v60H490Z',
  keyboard_arrow_down:
    'M480-357.85L253.85-584L296-626.15l184,184l184-184L706.15-584L480-357.85Z',
  check_circle:
    'M423.23-309.85L692.15-578.77L650-620.92L423.23-394.15l-114-114L267.08-466L423.23-309.85ZM480.07-100q-78.84,0-148.2-29.92T211.18-211.13T129.93-331.76T100-479.93t29.92-148.2t81.21-120.68t120.63-81.25T479.93-860t148.2,29.92t120.68,81.21t81.25,120.63T860-480.07t-29.92,148.2T748.87-211.18T628.24-129.93T480.07-100ZM480-160q134,0 227-93t93-227T707-707T480-800T253-707T160-480t93,227t227,93Zm0-320Z',
  computer:
    'M55.39-150.77v-60H904.61v60H55.39Zm116.92-100q-30.31,0-51.31-21t-21-51.31V-738.46q0-30.31 21-51.31t51.31-21H787.69q30.31,0 51.31,21t21,51.31v415.38q0,30.31-21,51.31t-51.31,21H172.31Zm0-60H787.69q4.62,0 8.46-3.85t3.85-8.46V-738.46q0-4.62-3.85-8.46t-8.46-3.85H172.31q-4.62,0-8.46,3.85T160-738.46v415.38q0,4.62 3.85,8.46t8.46,3.85Zm-12.31,0q0,0 0-3.85t0-8.46V-738.46q0-4.62 0-8.46t0-3.85t0,3.85t0,8.46v415.38q0,4.62 0,8.46t0,3.85Z',
  stop_circle:
    'M330-330H630V-630H330v300ZM480.07-100q-78.84,0-148.2-29.92T211.18-211.13T129.93-331.76T100-479.93t29.92-148.2t81.21-120.68t120.63-81.25T479.93-860t148.2,29.92t120.68,81.21t81.25,120.63T860-480.07t-29.92,148.2T748.87-211.18T628.24-129.93T480.07-100ZM480-160q134,0 227-93t93-227T707-707T480-800T253-707T160-480t93,227t227,93Zm0-320Z',
});

export const TITLEBAR_SSH_SWITCHER_CSS = [
  '[data-ag-clean-titlebar="1"] > div:first-child { font-size: 0 !important; gap: 0 !important; }',
  `[data-ag-clean-titlebar="1"] > div:first-child > :not(#${SSH_BADGE_HOST_ID}) { display: none !important; }`,
  `#${SSH_BADGE_HOST_ID} { display: inline-flex; align-items: center; flex-shrink: 0; max-width: 240px; min-width: 0; margin-right: 8px; font-size: 0.875rem; line-height: 1.25rem; -webkit-app-region: no-drag; pointer-events: auto; user-select: none; }`,
  `#${SSH_BADGE_HOST_ID}[hidden], #${SSH_MENU_ID}[hidden] { display: none !important; }`,
  `:where(#${SSH_BADGE_BTN_ID}) { display: inline-flex; align-items: center; justify-content: space-between; max-width: 100%; min-width: 0; height: 30px; padding: 4px 10px; border-radius: 8px; border: 1px solid var(--border, rgba(148, 163, 184, 0.24)); background: var(--card, rgba(24, 24, 27, 0.82)); color: var(--foreground, #f4f4f5); font-size: 0.875rem; line-height: 1.25rem; font-weight: 500; cursor: pointer; -webkit-app-region: no-drag; box-sizing: border-box; }`,
  `:where(#${SSH_BADGE_BTN_ID}:hover) { background: var(--muted, rgba(148, 163, 184, 0.14)); }`,
  `#${SSH_BADGE_BTN_ID}[aria-expanded="true"] .ag-ssh-chevron { transform: rotate(180deg); }`,
  `#${SSH_MENU_ID} { position: fixed; z-index: 2147482950; min-width: 212px; max-width: min(320px, calc(100vw - 16px)); -webkit-app-region: no-drag; pointer-events: auto; --ag-origin-x: 0%; --ag-origin-y: 0%; }`,
  `:where(#${SSH_MENU_ID}) { border-radius: 8px; border: 1px solid var(--border, rgba(148, 163, 184, 0.24)); background: var(--card, #18181b); color: var(--foreground, #f4f4f5); box-shadow: 0 10px 28px -8px rgba(0, 0, 0, 0.45); font-size: 0.875rem; line-height: 1.25rem; }`,
  `:where(#${SSH_MENU_ID} .ag-ssh-menu-item) { display: flex; align-items: center; gap: 6px; width: 100%; padding: 4px 8px; border: 0; border-radius: 6px; background: transparent; color: var(--secondary-foreground, var(--foreground, #e4e4e7)); font: inherit; font-size: 0.8125rem; line-height: 1.25rem; text-align: left; cursor: pointer; }`,
  `:where(#${SSH_MENU_ID} .ag-ssh-menu-item:hover), :where(#${SSH_MENU_ID} .ag-ssh-menu-item:focus-visible) { background: var(--secondary, rgba(148, 163, 184, 0.16)); color: var(--foreground, #f4f4f5); outline: none; }`,
].join('\n');

function createNativeMaterialSvg(doc, name, size, className = '') {
  const pathData = NATIVE_SSH_ICON_PATHS[name];
  const svg =
    typeof doc.createElementNS === 'function'
      ? doc.createElementNS(SVG_NS, 'svg')
      : doc.createElement('svg');
  svg.setAttribute('xmlns', SVG_NS);
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 -960 960 960');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  if (className) svg.setAttribute('class', className);
  if (pathData) {
    const p =
      typeof doc.createElementNS === 'function'
        ? doc.createElementNS(SVG_NS, 'path')
        : doc.createElement('path');
    p.setAttribute('d', pathData);
    svg.appendChild(p);
  }
  return svg;
}

/**
 * Locate Antigravity's primary left-sidebar toggle button (ignoring any aux-pane
 * table-of-contents button that also uses `data-testid="sidebar-toggle"`).
 */
export function findPrimarySidebarToggle(doc) {
  if (!doc) return null;
  try {
    const topLeft = doc.querySelector?.('div.absolute.left-0.top-0 [data-testid="sidebar-toggle"]');
    if (topLeft) return topLeft;
  } catch {}
  const all = doc.querySelectorAll?.('[data-testid="sidebar-toggle"]');
  if (!all || !all.length) return null;
  for (let i = 0; i < all.length; i += 1) {
    const el = all[i];
    if (!el) continue;
    if (String(el.getAttribute?.('aria-label') || '') === 'Toggle Sidebar') {
      return el;
    }
  }
  for (let i = 0; i < all.length; i += 1) {
    const el = all[i];
    if (!el) continue;
    if (!el.closest?.('[data-testid="pane-title-bar"], [data-testid="aux-pane-split"]')) {
      return el;
    }
  }
  return null;
}

/**
 * Determine whether Antigravity's left sidebar or its native `[data-testid="ssh-machine-switcher"]`
 * is currently open, peeking, animating out while still visible, or otherwise on-screen.
 *
 * Guarantees that `shouldHideTopbarBadge` is `true` whenever the native sidebar SSH indicator
 * could be visible on screen — preventing two SSH indicators from ever appearing simultaneously.
 */
export function detectSidebarAndNativeSshVisibility(
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null
) {
  if (!doc) {
    return {
      sidebarOpen: false,
      sidebarPeeking: false,
      nativeSwitcherVisible: false,
      shouldHideTopbarBadge: false,
    };
  }

  const getStyle =
    typeof win?.getComputedStyle === 'function' ? win.getComputedStyle.bind(win) : null;
  const safeComputedStyle = (el) => {
    if (!el || !getStyle) return null;
    try {
      return getStyle(el);
    } catch {
      return null;
    }
  };

  const sidebarSplit = doc.querySelector?.('[data-testid="sidebar-split"]') || null;
  const firstPane = sidebarSplit?.firstElementChild || null;
  const peekSurface =
    firstPane?.querySelector?.('[data-peek-surface]') ||
    doc.querySelector?.('[data-peek-surface]') ||
    null;
  const peekState = String(peekSurface?.getAttribute?.('data-peek-surface') || '')
    .trim()
    .toLowerCase();
  const sidebarPeeking = peekState === 'open';

  const primaryToggle = findPrimarySidebarToggle(doc);
  const toggleExpandedAttr = primaryToggle?.getAttribute?.('aria-expanded');

  // Narrow-viewport popover sidebar drawer mode
  const popoverBackdrop = doc.querySelector?.('[data-testid="sidebar-popover-backdrop"]') || null;
  const popoverDrawer = popoverBackdrop?.nextElementSibling || null;
  const isPopoverDrawerOpen = Boolean(
    popoverBackdrop &&
      (popoverBackdrop.getAttribute?.('data-browser-occluder') === 'true' ||
        (popoverDrawer &&
          popoverDrawer.getAttribute?.('role') === 'dialog' &&
          popoverDrawer.getAttribute?.('aria-hidden') === 'false'))
  );

  let isSplitOpen = false;
  let firstPaneRect = null;
  let firstPaneClipsOverflow = false;
  let firstPaneComputed = null;
  if (firstPane) {
    const inlineW = String(firstPane.style?.width || '').trim();
    const inlineVis = String(firstPane.style?.visibility || '').trim().toLowerCase();
    firstPaneComputed = safeComputedStyle(firstPane);
    firstPaneRect =
      typeof firstPane.getBoundingClientRect === 'function'
        ? firstPane.getBoundingClientRect()
        : null;
    const ov = String(
      firstPaneComputed?.overflowX ||
        firstPaneComputed?.overflow ||
        firstPane.style?.overflow ||
        ''
    )
      .trim()
      .toLowerCase();
    firstPaneClipsOverflow = ov === 'hidden' || ov === 'clip';

    const inlineWidthZero = inlineW === '0' || inlineW === '0px';
    const inlineWidthNonZero = Boolean(inlineW && !inlineWidthZero && inlineW !== 'auto');
    if (inlineWidthZero) {
      isSplitOpen = false;
    } else if (inlineWidthNonZero && inlineVis !== 'hidden') {
      isSplitOpen = true;
    } else if (toggleExpandedAttr === 'true') {
      isSplitOpen = true;
    } else if (toggleExpandedAttr === 'false') {
      isSplitOpen = false;
    } else if (
      firstPaneRect &&
      firstPaneRect.width > 2 &&
      firstPaneComputed?.display !== 'none' &&
      firstPaneComputed?.visibility !== 'hidden'
    ) {
      isSplitOpen = true;
    }
  }

  let sidebarOpen = isSplitOpen || isPopoverDrawerOpen;
  if (!firstPane && !popoverBackdrop && toggleExpandedAttr === 'true') {
    sidebarOpen = true;
  }

  let nativeSwitcherVisible = false;
  const nativeSwitcher = doc.querySelector?.('[data-testid="ssh-machine-switcher"]') || null;
  if (nativeSwitcher) {
    const hiddenAncestor = nativeSwitcher.closest?.('[aria-hidden="true"], [hidden]') || null;
    const swComputed = safeComputedStyle(nativeSwitcher);
    const swOpacity =
      swComputed?.opacity !== undefined && swComputed?.opacity !== ''
        ? Number.parseFloat(swComputed.opacity)
        : 1;
    const swStyleHidden =
      swComputed?.display === 'none' ||
      swComputed?.visibility === 'hidden' ||
      (Number.isFinite(swOpacity) && swOpacity <= 0.01);

    const insideFirstPane = Boolean(firstPane && firstPane.contains?.(nativeSwitcher));
    const paneFullyHidden =
      insideFirstPane &&
      !sidebarPeeking &&
      (firstPaneComputed
        ? firstPaneComputed.visibility === 'hidden' || firstPaneComputed.display === 'none'
        : String(firstPane.style?.visibility || '').toLowerCase() === 'hidden');

    if (!hiddenAncestor && !swStyleHidden && !paneFullyHidden) {
      const rect =
        typeof nativeSwitcher.getBoundingClientRect === 'function'
          ? nativeSwitcher.getBoundingClientRect()
          : null;
      if (rect && rect.width > 2 && rect.height > 2 && rect.bottom > 2) {
        let visibleRight = rect.right;
        if (insideFirstPane && firstPaneClipsOverflow && firstPaneRect && !sidebarPeeking) {
          visibleRight = Math.min(visibleRight, firstPaneRect.right);
        }
        const visibleWidth = visibleRight - Math.max(rect.left, 0);
        if (visibleWidth > 2) {
          nativeSwitcherVisible = true;
        }
      }
    }
  }

  const shouldHideTopbarBadge = Boolean(sidebarOpen || sidebarPeeking || nativeSwitcherVisible);
  return {
    sidebarOpen,
    sidebarPeeking,
    nativeSwitcherVisible,
    shouldHideTopbarBadge,
  };
}

/**
 * Create the interactive native-parity Topbar SSH Machine Switcher controller.
 */
export function createTopbarSshSwitcher({
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  onBeforeOpen = null,
} = {}) {
  let disposed = false;
  let menuOpen = false;
  let currentCleanHost = '';
  let transitionRecheckTimer = null;

  try {
    doc?.getElementById?.(SSH_BADGE_HOST_ID)?.remove?.();
    doc?.getElementById?.(SSH_MENU_ID)?.remove?.();
  } catch {}

  const hostEl = doc.createElement('div');
  hostEl.id = SSH_BADGE_HOST_ID;
  hostEl.className = 'ag-topbar-ssh-switcher';
  hostEl.setAttribute('data-ag-owned', '1');
  hostEl.setAttribute('hidden', '');

  const triggerBtn = doc.createElement('button');
  triggerBtn.id = SSH_BADGE_BTN_ID;
  triggerBtn.type = 'button';
  triggerBtn.setAttribute('data-ag-owned', '1');
  triggerBtn.setAttribute('data-testid', 'ag-topbar-ssh-machine-switcher');
  triggerBtn.setAttribute('aria-haspopup', 'listbox');
  triggerBtn.setAttribute('aria-expanded', 'false');
  triggerBtn.className =
    'flex items-center justify-between px-3 py-1 rounded-lg border border-border bg-card text-foreground hover:bg-muted transition-colors text-sm font-medium group cursor-pointer';

  const triggerLeft = doc.createElement('div');
  triggerLeft.className = 'flex items-center gap-2 min-w-0 flex-1';

  const triggerTerminalIcon = createNativeMaterialSvg(
    doc,
    'terminal',
    14,
    'shrink-0 text-muted-foreground'
  );
  const triggerLabelSpan = doc.createElement('span');
  triggerLabelSpan.className = 'truncate text-left flex-1';
  triggerLabelSpan.textContent = 'SSH';

  triggerLeft.appendChild(triggerTerminalIcon);
  triggerLeft.appendChild(triggerLabelSpan);

  const triggerChevron = createNativeMaterialSvg(
    doc,
    'keyboard_arrow_down',
    16,
    'ag-ssh-chevron shrink-0 text-muted-foreground ml-1 transition-transform duration-200 group-aria-expanded:rotate-180'
  );

  triggerBtn.appendChild(triggerLeft);
  triggerBtn.appendChild(triggerChevron);
  hostEl.appendChild(triggerBtn);

  // --- Native-parity dropdown popup (Light DOM so host Tailwind & Obsidian Prism style it identically) ---
  const menuEl = doc.createElement('div');
  menuEl.id = SSH_MENU_ID;
  menuEl.setAttribute('data-ag-owned', '1');
  menuEl.setAttribute('data-select-popup', '');
  menuEl.setAttribute('data-testid', 'ag-topbar-ssh-machine-switcher-menu');
  menuEl.setAttribute('role', 'listbox');
  menuEl.setAttribute('aria-label', 'SSH machine switcher');
  menuEl.setAttribute('hidden', '');
  menuEl.className =
    'agy-overlay surface-glass border border-border rounded-lg bg-card text-foreground no-focus-ring flex flex-col shadow-md overflow-hidden';

  const menuInner = doc.createElement('div');
  menuInner.className = 'p-1 flex flex-col gap-px w-full';

  // Section 1: Connected status notice (matches native aUe)
  const statusNotice = doc.createElement('div');
  statusNotice.setAttribute('role', 'presentation');
  statusNotice.setAttribute('data-testid', 'ag-topbar-ssh-machine-switcher-status');
  statusNotice.className =
    'flex items-center gap-1.5 px-2 py-1 text-sm text-muted-foreground contain-inline-size';

  const statusIconWrap = doc.createElement('span');
  statusIconWrap.className = 'flex shrink-0';
  statusIconWrap.appendChild(createNativeMaterialSvg(doc, 'check_circle', 14));

  const statusTextSpan = doc.createElement('span');
  statusTextSpan.className = 'min-w-0 break-words';
  statusTextSpan.textContent = 'Connected via SSH';

  statusNotice.appendChild(statusIconWrap);
  statusNotice.appendChild(statusTextSpan);
  menuInner.appendChild(statusNotice);

  // Section 2: Switch To -> This Computer (shown when window.sshRemote.openLocalWindow exists)
  const switchDivider = doc.createElement('div');
  switchDivider.setAttribute('role', 'presentation');
  switchDivider.className = 'my-1 border-t border-border';

  const switchHeading = doc.createElement('div');
  switchHeading.setAttribute('role', 'presentation');
  switchHeading.className =
    'select-none px-2 pt-1 pb-1 text-sm font-medium text-muted-foreground';
  switchHeading.textContent = 'Switch To';

  const thisComputerBtn = doc.createElement('button');
  thisComputerBtn.type = 'button';
  thisComputerBtn.setAttribute('role', 'option');
  thisComputerBtn.setAttribute('data-ag-ssh-action', 'this-computer');
  thisComputerBtn.setAttribute('data-testid', 'ag-topbar-ssh-machine-switcher-this-computer');
  thisComputerBtn.className =
    'ag-ssh-menu-item agy-overlay-item w-full text-left whitespace-nowrap transition-colors duration-150 select-none rounded-md flex items-center gap-1.5 px-2 py-1 text-compact outline-none no-focus-ring text-secondary-foreground hover:bg-secondary hover:text-foreground focus:bg-secondary focus:text-foreground cursor-pointer';

  const computerIconWrap = doc.createElement('span');
  computerIconWrap.className = 'flex shrink-0 items-center justify-center';
  computerIconWrap.appendChild(createNativeMaterialSvg(doc, 'computer', 14));

  const computerLabel = doc.createElement('span');
  computerLabel.className = 'truncate';
  computerLabel.textContent = 'This Computer';

  thisComputerBtn.appendChild(computerIconWrap);
  thisComputerBtn.appendChild(computerLabel);

  menuInner.appendChild(switchDivider);
  menuInner.appendChild(switchHeading);
  menuInner.appendChild(thisComputerBtn);

  // Section 3: Actions -> Stop SSH Server… (shown when window.sshRemote.stopServer exists)
  const stopDivider = doc.createElement('div');
  stopDivider.setAttribute('role', 'presentation');
  stopDivider.className = 'my-1 border-t border-border';

  const stopServerBtn = doc.createElement('button');
  stopServerBtn.type = 'button';
  stopServerBtn.setAttribute('role', 'option');
  stopServerBtn.setAttribute('data-ag-ssh-action', 'stop-server');
  stopServerBtn.setAttribute('data-testid', 'ag-topbar-ssh-machine-switcher-stop-server');
  stopServerBtn.className =
    'ag-ssh-menu-item agy-overlay-item w-full text-left whitespace-nowrap transition-colors duration-150 select-none rounded-md flex items-center gap-1.5 px-2 py-1 text-compact outline-none no-focus-ring text-secondary-foreground hover:bg-secondary hover:text-foreground focus:bg-secondary focus:text-foreground cursor-pointer';

  const stopIconWrap = doc.createElement('span');
  stopIconWrap.className = 'flex shrink-0 items-center justify-center';
  stopIconWrap.appendChild(createNativeMaterialSvg(doc, 'stop_circle', 14));

  const stopLabel = doc.createElement('span');
  stopLabel.className = 'truncate';
  stopLabel.textContent = 'Stop SSH Server\u2026';

  stopServerBtn.appendChild(stopIconWrap);
  stopServerBtn.appendChild(stopLabel);

  menuInner.appendChild(stopDivider);
  menuInner.appendChild(stopServerBtn);
  menuEl.appendChild(menuInner);

  function getSshRemoteApi() {
    const api = win?.sshRemote;
    return api && typeof api === 'object' ? api : null;
  }

  function syncMenuActionVisibility() {
    const api = getSshRemoteApi();
    const canOpenLocal = Boolean(api && typeof api.openLocalWindow === 'function');
    const canStopServer = Boolean(api && typeof api.stopServer === 'function');
    if (canOpenLocal) {
      switchDivider.removeAttribute('hidden');
      switchHeading.removeAttribute('hidden');
      thisComputerBtn.removeAttribute('hidden');
    } else {
      switchDivider.setAttribute('hidden', '');
      switchHeading.setAttribute('hidden', '');
      thisComputerBtn.setAttribute('hidden', '');
    }
    if (canStopServer) {
      stopDivider.removeAttribute('hidden');
      stopServerBtn.removeAttribute('hidden');
    } else {
      stopDivider.setAttribute('hidden', '');
      stopServerBtn.setAttribute('hidden', '');
    }
  }

  function getVisibleMenuItems() {
    const items = [];
    if (!thisComputerBtn.hasAttribute('hidden')) items.push(thisComputerBtn);
    if (!stopServerBtn.hasAttribute('hidden')) items.push(stopServerBtn);
    return items;
  }

  function positionMenu() {
    if (!menuOpen || disposed || !triggerBtn.isConnected) return;
    if (typeof triggerBtn.getBoundingClientRect !== 'function') return;
    const rect = triggerBtn.getBoundingClientRect();
    if (!rect || (rect.width <= 0 && rect.height <= 0)) {
      closeMenu({ restoreFocus: false });
      return;
    }
    const vw = Math.max(320, Number(win?.innerWidth || doc?.documentElement?.clientWidth || 1024));
    const vh = Math.max(240, Number(win?.innerHeight || doc?.documentElement?.clientHeight || 768));
    const minW = Math.max(Math.round(rect.width), 212);
    menuEl.style.minWidth = `${minW}px`;
    const menuRect =
      typeof menuEl.getBoundingClientRect === 'function' ? menuEl.getBoundingClientRect() : null;
    const menuW = Math.max(minW, Math.round(menuRect?.width || minW));
    const menuH = Math.max(40, Math.round(menuRect?.height || 140));
    const left = Math.max(8, Math.min(Math.round(rect.left), vw - menuW - 8));
    const top = Math.max(8, Math.min(Math.round(rect.bottom + 4), vh - menuH - 8));
    menuEl.style.left = `${left}px`;
    menuEl.style.top = `${top}px`;
  }

  function closeMenu({ restoreFocus = false } = {}) {
    if (!menuOpen) return;
    menuOpen = false;
    triggerBtn.setAttribute('aria-expanded', 'false');
    menuEl.setAttribute('hidden', '');
    if (restoreFocus && triggerBtn.isConnected && !hostEl.hasAttribute('hidden')) {
      try {
        if (!doc.hasFocus || doc.hasFocus()) {
          triggerBtn.focus?.();
        }
      } catch {}
    }
  }

  function openMenu() {
    if (disposed || hostEl.hasAttribute('hidden') || !hostEl.isConnected) return;
    syncMenuActionVisibility();
    try {
      onBeforeOpen?.();
    } catch {}
    const mountParent = doc.body || doc.documentElement;
    if (mountParent && menuEl.parentElement !== mountParent) {
      mountParent.appendChild(menuEl);
    }
    menuOpen = true;
    triggerBtn.setAttribute('aria-expanded', 'true');
    menuEl.removeAttribute('hidden');
    positionMenu();
  }

  function toggleMenu() {
    if (menuOpen) {
      closeMenu({ restoreFocus: false });
    } else {
      openMenu();
    }
  }

  function handleSwitchToThisComputer() {
    const api = getSshRemoteApi();
    closeMenu({ restoreFocus: false });
    if (api && typeof api.openLocalWindow === 'function') {
      Promise.resolve()
        .then(() => api.openLocalWindow())
        .catch(() => {});
    }
  }

  function handleStopServer() {
    const api = getSshRemoteApi();
    closeMenu({ restoreFocus: true });
    if (api && typeof api.stopServer === 'function') {
      Promise.resolve()
        .then(() => api.stopServer())
        .catch(() => {});
    }
  }

  const onHostStopProp = (e) => e?.stopPropagation?.();
  const onTriggerClick = (e) => {
    e?.stopPropagation?.();
    toggleMenu();
  };
  const onTriggerKeyDown = (e) => {
    if (!e) return;
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      if (!menuOpen && e.key === 'ArrowDown') {
        e.preventDefault?.();
        e.stopPropagation?.();
        openMenu();
        const items = getVisibleMenuItems();
        items[0]?.focus?.();
      }
    } else if (e.key === 'Escape' && menuOpen) {
      e.preventDefault?.();
      e.stopPropagation?.();
      closeMenu({ restoreFocus: true });
    }
  };
  const onMenuKeyDown = (e) => {
    if (!e) return;
    if (e.key === 'Escape') {
      e.preventDefault?.();
      e.stopPropagation?.();
      closeMenu({ restoreFocus: true });
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const items = getVisibleMenuItems();
      if (!items.length) return;
      e.preventDefault?.();
      e.stopPropagation?.();
      const idx = items.indexOf(doc.activeElement);
      const nextIdx =
        e.key === 'ArrowDown'
          ? idx < 0
            ? 0
            : (idx + 1) % items.length
          : idx <= 0
            ? items.length - 1
            : idx - 1;
      items[nextIdx]?.focus?.();
    }
  };
  const onThisComputerClick = (e) => {
    e?.stopPropagation?.();
    handleSwitchToThisComputer();
  };
  const onStopServerClick = (e) => {
    e?.stopPropagation?.();
    handleStopServer();
  };

  hostEl.addEventListener?.('mousedown', onHostStopProp);
  hostEl.addEventListener?.('pointerdown', onHostStopProp);
  menuEl.addEventListener?.('mousedown', onHostStopProp);
  menuEl.addEventListener?.('pointerdown', onHostStopProp);
  triggerBtn.addEventListener?.('click', onTriggerClick);
  triggerBtn.addEventListener?.('keydown', onTriggerKeyDown);
  menuEl.addEventListener?.('keydown', onMenuKeyDown);
  thisComputerBtn.addEventListener?.('click', onThisComputerClick);
  stopServerBtn.addEventListener?.('click', onStopServerClick);

  function clearTransitionRecheck() {
    if (transitionRecheckTimer) {
      clearTimeout(transitionRecheckTimer);
      transitionRecheckTimer = null;
    }
  }

  function updateHostLabel(hostName) {
    const raw = String(hostName || '').trim();
    const cleanHost = raw.replace(/^SSH\s*[:·]\s*/i, '').trim();
    const hasDistinctHost = Boolean(cleanHost && !/^SSH$/i.test(cleanHost));
    currentCleanHost = hasDistinctHost ? cleanHost : '';
    const displayLabel = hasDistinctHost ? `SSH: ${cleanHost}` : 'SSH';
    if (triggerLabelSpan.textContent !== displayLabel) {
      triggerLabelSpan.textContent = displayLabel;
    }
    if (triggerBtn.getAttribute('title') !== displayLabel) {
      triggerBtn.setAttribute('title', displayLabel);
    }
    const statusText = hasDistinctHost ? `Connected to ${cleanHost}` : 'Connected via SSH';
    if (statusTextSpan.textContent !== statusText) {
      statusTextSpan.textContent = statusText;
    }
    return { cleanHost, hasDistinctHost, displayLabel };
  }

  function hideHost() {
    closeMenu({ restoreFocus: false });
    if (!hostEl.hasAttribute('hidden')) {
      hostEl.setAttribute('hidden', '');
    }
  }

  function sync({ hostName, leftContainer, onNeedsRecheck = null } = {}) {
    if (disposed) return { visible: false, cleanHost: '', hasDistinctHost: false };
    if (!hostName) {
      clearTransitionRecheck();
      hideHost();
      if (hostEl.isConnected) {
        try {
          hostEl.remove();
        } catch {}
      }
      return { visible: false, cleanHost: '', hasDistinctHost: false };
    }

    const { cleanHost, hasDistinctHost } = updateHostLabel(hostName);
    const vis = detectSidebarAndNativeSshVisibility(doc, win);

    if (vis.shouldHideTopbarBadge) {
      hideHost();
      // If sidebar is logically closed (closing transition in progress) while native switcher is still
      // sliding off-screen, schedule a fallback recheck so the topbar badge appears once off-screen.
      if (!vis.sidebarOpen && !vis.sidebarPeeking && vis.nativeSwitcherVisible && onNeedsRecheck) {
        if (!transitionRecheckTimer) {
          transitionRecheckTimer = setTimeout(() => {
            transitionRecheckTimer = null;
            if (!disposed) onNeedsRecheck();
          }, 540);
        }
      } else {
        clearTransitionRecheck();
      }
      return { visible: false, cleanHost, hasDistinctHost, visibility: vis };
    }

    clearTransitionRecheck();
    if (leftContainer && hostEl.parentElement !== leftContainer) {
      if (leftContainer.firstChild) {
        leftContainer.insertBefore(hostEl, leftContainer.firstChild);
      } else {
        leftContainer.appendChild(hostEl);
      }
    }
    if (hostEl.hasAttribute('hidden')) {
      hostEl.removeAttribute('hidden');
    }
    if (menuOpen) {
      positionMenu();
    }
    return { visible: true, cleanHost, hasDistinctHost, visibility: vis };
  }

  function containsEvent(e) {
    if (!e) return false;
    const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
    if (Array.isArray(path)) {
      if (path.includes(hostEl) || path.includes(menuEl)) return true;
    }
    const target = e.target;
    if (target && (hostEl.contains?.(target) || menuEl.contains?.(target))) {
      return true;
    }
    return false;
  }

  function destroy() {
    disposed = true;
    clearTransitionRecheck();
    closeMenu({ restoreFocus: false });
    hostEl.removeEventListener?.('mousedown', onHostStopProp);
    hostEl.removeEventListener?.('pointerdown', onHostStopProp);
    menuEl.removeEventListener?.('mousedown', onHostStopProp);
    menuEl.removeEventListener?.('pointerdown', onHostStopProp);
    triggerBtn.removeEventListener?.('click', onTriggerClick);
    triggerBtn.removeEventListener?.('keydown', onTriggerKeyDown);
    menuEl.removeEventListener?.('keydown', onMenuKeyDown);
    thisComputerBtn.removeEventListener?.('click', onThisComputerClick);
    stopServerBtn.removeEventListener?.('click', onStopServerClick);
    try {
      hostEl.remove();
    } catch {}
    try {
      menuEl.remove();
    } catch {}
  }

  return {
    hostEl,
    triggerBtn,
    menuEl,
    thisComputerBtn,
    stopServerBtn,
    isOpen: () => menuOpen,
    getCleanHost: () => currentCleanHost,
    openMenu,
    closeMenu,
    positionMenu,
    containsEvent,
    sync,
    destroy,
  };
}
