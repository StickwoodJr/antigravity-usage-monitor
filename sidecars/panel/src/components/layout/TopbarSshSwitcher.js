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
  folder:
    'M172.31-180Q142-180 121-201t-21-51.31V-707.69Q100-738 121-759t51.31-21h213.84l80 80h321.54Q818-700 839-679t21 51.31v375.38Q860-222 839-201t-51.31 21H172.31Zm0-60h615.38q4.62 0 8.46-3.85 3.85-3.84 3.85-8.46v-375.38q0-4.62-3.85-8.46-3.84-3.85-8.46-3.85H441.23l-80-80H172.31q-4.62 0-8.46 3.85-3.85 3.84-3.85 8.46v455.38q0 4.62 3.85 8.46 3.84 3.85 8.46 3.85ZM160-240v-480 480Z',
});

export const DEFAULT_FOLDER_ICON_MASK_URL = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="${SVG_NS}" viewBox="0 -960 960 960"><path fill="#000" d="${NATIVE_SSH_ICON_PATHS.folder}"/></svg>`
)}")`;

export const TITLEBAR_SSH_SWITCHER_CSS = [
  '[data-ag-clean-titlebar="1"] { align-items: center !important; column-gap: 8px !important; }',
  '[data-ag-clean-titlebar="1"] > div:first-child { display: flex; align-items: center; gap: 6px !important; min-width: 0 !important; flex: 1 1 0% !important; overflow: hidden !important; }',
  '[data-ag-clean-titlebar="1"] > div:first-child > #' + SSH_BADGE_HOST_ID + ' { margin-right: 0 !important; }',
  '[data-ag-tb-right="1"] { display: inline-flex !important; align-items: center !important; gap: 4px !important; flex-shrink: 0 !important; }',
  '[data-ag-tb-right="1"] > [data-ag-tb-icon-group="1"] { display: inline-flex !important; align-items: center !important; gap: 4px !important; margin: 0 !important; padding: 0 !important; flex-shrink: 0 !important; }',
  '[data-ag-tb-right="1"] [data-ag-tb-icon-btn="1"] { display: inline-flex !important; align-items: center !important; justify-content: center !important; width: 28px !important; height: 28px !important; min-width: 28px !important; min-height: 28px !important; padding: 0 !important; margin: 0 !important; flex-shrink: 0 !important; }',
  '[data-ag-bc-layout="inline"] { display: inline-flex; align-items: center; min-width: 0 !important; overflow: hidden !important; }',
  '[data-ag-bc-layout="inline"] > [data-ag-bc-role="project"] { flex: 0 1 auto !important; max-width: min(36%, 196px) !important; min-width: 56px !important; overflow: hidden !important; text-overflow: ellipsis !important; white-space: nowrap !important; }',
  '[data-ag-bc-layout="inline"] > [data-ag-bc-role="title"] { flex: 0 1 auto !important; text-align: left !important; min-width: 0 !important; overflow: hidden !important; text-overflow: ellipsis !important; white-space: nowrap !important; }',
  '[data-ag-bc-layout="inline"] [data-testid="breadcrumb-segment"] { min-width: 0 !important; max-width: 100% !important; overflow: hidden !important; text-overflow: ellipsis !important; white-space: nowrap !important; }',
  '[data-ag-bc-layout="inline"] [data-testid="breadcrumb-segment"][data-ag-bc-seg="project"]:not(:has(svg)) { position: relative !important; padding-left: 23px !important; }',
  `[data-ag-bc-layout="inline"] [data-testid="breadcrumb-segment"][data-ag-bc-seg="project"]:not(:has(svg))::before { content: "" !important; position: absolute !important; left: 6px !important; top: 50% !important; transform: translateY(-50%) !important; width: 13px !important; height: 13px !important; background-color: currentColor !important; opacity: 0.78 !important; -webkit-mask-image: var(--ag-bc-folder-mask, ${DEFAULT_FOLDER_ICON_MASK_URL}); mask-image: var(--ag-bc-folder-mask, ${DEFAULT_FOLDER_ICON_MASK_URL}); -webkit-mask-repeat: no-repeat !important; mask-repeat: no-repeat !important; -webkit-mask-position: center !important; mask-position: center !important; -webkit-mask-size: contain !important; mask-size: contain !important; pointer-events: none !important; }`,
  '[data-ag-bc-layout="inline"] [data-testid="breadcrumb-segment"][data-ag-bc-seg="project"]:not(:has(svg)):hover::before { opacity: 1 !important; }',
  '[data-ag-bc-layout="stacked-col"] { display: flex !important; flex-direction: column !important; align-items: flex-start !important; justify-content: center !important; gap: 1px !important; flex: 1 1 0% !important; min-width: 0 !important; max-width: 100% !important; overflow: hidden !important; font-size: 0 !important; line-height: 0 !important; }',
  '[data-ag-bc-layout="stacked-grid"] { display: grid !important; grid-template-columns: minmax(0, 1fr) !important; grid-template-rows: auto auto !important; grid-auto-rows: 0px !important; align-items: center !important; align-content: center !important; justify-items: start !important; column-gap: 0 !important; row-gap: 1px !important; font-size: 0 !important; line-height: 0 !important; }',
  '[data-ag-bc-layout="stacked-grid"][data-ag-bc-has-ssh="1"] { grid-template-columns: auto minmax(0, 1fr) !important; column-gap: 6px !important; }',
  '[data-ag-bc-layout="stacked-grid"][data-ag-bc-has-trailing="1"] { grid-template-columns: minmax(0, 1fr) auto !important; column-gap: 6px !important; }',
  '[data-ag-bc-layout="stacked-grid"][data-ag-bc-has-ssh="1"][data-ag-bc-has-trailing="1"] { grid-template-columns: auto minmax(0, 1fr) auto !important; column-gap: 6px !important; }',
  `[data-ag-bc-layout="stacked-grid"] > #${SSH_BADGE_HOST_ID} { grid-column: 1 !important; grid-row: 1 / span 2 !important; margin-right: 0 !important; align-self: center !important; }`,
  '[data-ag-bc-layout="stacked-grid"] > [data-ag-bc-role="project"] { grid-column: 1 !important; grid-row: 1 !important; }',
  '[data-ag-bc-layout="stacked-grid"] > [data-ag-bc-role="title"] { grid-column: 1 !important; grid-row: 2 !important; }',
  '[data-ag-bc-layout="stacked-grid"][data-ag-bc-has-ssh="1"] > [data-ag-bc-role="project"] { grid-column: 2 !important; }',
  '[data-ag-bc-layout="stacked-grid"][data-ag-bc-has-ssh="1"] > [data-ag-bc-role="title"] { grid-column: 2 !important; }',
  '[data-ag-bc-layout="stacked-grid"] > [data-ag-bc-role="trailing"] { grid-column: 2 !important; grid-row: 1 / span 2 !important; align-self: center !important; font-size: 0.875rem !important; line-height: 1.25rem !important; }',
  '[data-ag-bc-layout="stacked-grid"][data-ag-bc-has-ssh="1"] > [data-ag-bc-role="trailing"] { grid-column: 3 !important; }',
  '[data-ag-bc-layout^="stacked"] [data-ag-bc-role="sep"] { display: none !important; }',
  '[data-ag-bc-layout^="stacked"] [data-ag-bc-role="project"] { max-width: 100% !important; min-width: 0 !important; overflow: hidden !important; text-overflow: ellipsis !important; white-space: nowrap !important; font-size: 10.5px !important; line-height: 13px !important; height: 13px !important; margin: 0 !important; }',
  '[data-ag-bc-layout^="stacked"] [data-ag-bc-role="project"]:not([data-testid="breadcrumb-segment"]) { padding: 0 !important; }',
  '[data-ag-bc-layout^="stacked"] [data-ag-bc-role="project"][data-testid="breadcrumb-segment"], [data-ag-bc-layout^="stacked"] [data-ag-bc-role="project"] [data-testid="breadcrumb-segment"] { max-width: 100% !important; min-width: 0 !important; overflow: hidden !important; text-overflow: ellipsis !important; white-space: nowrap !important; font-size: 10.5px !important; line-height: 13px !important; height: 13px !important; padding: 0 4px !important; margin: 0 !important; font-weight: 450 !important; opacity: 0.84 !important; letter-spacing: 0.01em !important; }',
  '[data-ag-bc-layout^="stacked"] [data-ag-bc-role="project"][data-ag-bc-seg="project"]:not(:has(svg)), [data-ag-bc-layout^="stacked"] [data-ag-bc-role="project"] [data-ag-bc-seg="project"]:not(:has(svg)) { position: relative !important; padding: 0 4px 0 20px !important; }',
  `[data-ag-bc-layout^="stacked"] [data-ag-bc-role="project"][data-ag-bc-seg="project"]:not(:has(svg))::before, [data-ag-bc-layout^="stacked"] [data-ag-bc-role="project"] [data-ag-bc-seg="project"]:not(:has(svg))::before { content: "" !important; position: absolute !important; left: 4px !important; top: 50% !important; transform: translateY(-50%) !important; width: 12px !important; height: 12px !important; background-color: currentColor !important; opacity: 0.82 !important; -webkit-mask-image: var(--ag-bc-folder-mask, ${DEFAULT_FOLDER_ICON_MASK_URL}); mask-image: var(--ag-bc-folder-mask, ${DEFAULT_FOLDER_ICON_MASK_URL}); -webkit-mask-repeat: no-repeat !important; mask-repeat: no-repeat !important; -webkit-mask-position: center !important; mask-position: center !important; -webkit-mask-size: contain !important; mask-size: contain !important; pointer-events: none !important; }`,
  '[data-ag-bc-layout^="stacked"] [data-ag-bc-role="project"][data-ag-bc-seg="project"]:not(:has(svg)):hover::before, [data-ag-bc-layout^="stacked"] [data-ag-bc-role="project"] [data-ag-bc-seg="project"]:not(:has(svg)):hover::before { opacity: 1 !important; }',
  '[data-ag-bc-layout^="stacked"] [data-ag-bc-role="title"] { max-width: 100% !important; min-width: 0 !important; overflow: hidden !important; text-overflow: ellipsis !important; white-space: nowrap !important; font-size: 12.5px !important; line-height: 15px !important; height: 15px !important; margin: 0 !important; }',
  '[data-ag-bc-layout^="stacked"] [data-ag-bc-role="title"]:not([data-testid="breadcrumb-segment"]) { padding: 0 !important; }',
  '[data-ag-bc-layout^="stacked"] [data-ag-bc-role="title"][data-testid="breadcrumb-segment"], [data-ag-bc-layout^="stacked"] [data-ag-bc-role="title"] [data-testid="breadcrumb-segment"] { max-width: 100% !important; min-width: 0 !important; overflow: hidden !important; text-overflow: ellipsis !important; white-space: nowrap !important; font-size: 12.5px !important; line-height: 15px !important; height: 15px !important; padding: 0 4px !important; margin: 0 !important; font-weight: 500 !important; }',
  '[data-ag-bc-layout^="stacked"] [data-testid="breadcrumb-segment"]:not(:has(> *)) { display: block !important; }',
  '[data-ag-bc-layout^="stacked"] [data-testid="breadcrumb-segment"]:has(> *) { display: inline-flex !important; align-items: center !important; gap: 4px !important; }',
  '[data-ag-bc-layout^="stacked"] [data-testid="breadcrumb-segment"]:has(> *) > :is(span, div) { min-width: 0 !important; max-width: 100% !important; overflow: hidden !important; text-overflow: ellipsis !important; white-space: nowrap !important; }',
  '[data-ag-bc-layout^="stacked"] [data-testid="breadcrumb-segment"]:has(> *) > svg { flex-shrink: 0 !important; width: 12px !important; height: 12px !important; }',
  `#${SSH_BADGE_HOST_ID} { display: inline-flex; align-items: center; flex-shrink: 0; max-width: 240px; min-width: 0; height: 28px; margin-right: 6px; font-size: 0.8125rem; line-height: 18px; -webkit-app-region: no-drag; pointer-events: auto; user-select: none; }`,
  `#${SSH_BADGE_HOST_ID} #${SSH_BADGE_BTN_ID} { height: 28px !important; padding: 0 8px 0 9px !important; font-size: 0.8125rem !important; line-height: 18px !important; }`,
  `#${SSH_BADGE_HOST_ID} .ag-ssh-left { gap: 6px !important; }`,
  `#${SSH_BADGE_HOST_ID} .ag-ssh-chevron { margin-left: 4px !important; }`,
  `#${SSH_BADGE_HOST_ID}[data-compact="compact"] { max-width: 152px; margin-right: 6px; font-size: 0.75rem; line-height: 18px; }`,
  `#${SSH_BADGE_HOST_ID}[data-compact="compact"] #${SSH_BADGE_BTN_ID} { height: 28px !important; padding: 0 7px !important; font-size: 0.75rem !important; line-height: 18px !important; }`,
  `#${SSH_BADGE_HOST_ID}[data-compact="compact"] .ag-ssh-left { gap: 5px !important; }`,
  `#${SSH_BADGE_HOST_ID}[data-compact="icon"] { max-width: none; margin-right: 6px; }`,
  `#${SSH_BADGE_HOST_ID}[data-compact="icon"] #${SSH_BADGE_BTN_ID} { height: 28px !important; padding: 0 6px !important; }`,
  `#${SSH_BADGE_HOST_ID}[data-compact="icon"] .ag-ssh-left { gap: 0 !important; }`,
  `#${SSH_BADGE_HOST_ID}[data-compact="icon"] .ag-ssh-label { display: none !important; }`,
  `#${SSH_BADGE_HOST_ID}[data-compact="icon"] .ag-ssh-chevron { margin-left: 2px !important; }`,
  `#${SSH_BADGE_HOST_ID}[hidden], #${SSH_MENU_ID}[hidden] { display: none !important; }`,
  `:where(#${SSH_BADGE_BTN_ID}) { display: inline-flex; align-items: center; justify-content: space-between; max-width: 100%; min-width: 0; height: 28px; padding: 0 8px 0 9px; border-radius: 8px; border: 1px solid var(--border, rgba(148, 163, 184, 0.24)); background: var(--card, rgba(24, 24, 27, 0.82)); color: var(--foreground, #f4f4f5); font-size: 0.8125rem; line-height: 18px; font-weight: 500; cursor: pointer; -webkit-app-region: no-drag; box-sizing: border-box; }`,
  `:where(#${SSH_BADGE_BTN_ID}:hover) { background: var(--muted, rgba(148, 163, 184, 0.14)); }`,
  `#${SSH_BADGE_BTN_ID}[aria-expanded="true"] .ag-ssh-chevron { transform: rotate(180deg); }`,
  `#${SSH_MENU_ID} { position: fixed; z-index: 2147482950; min-width: 212px; max-width: min(320px, calc(100vw - 16px)); -webkit-app-region: no-drag; pointer-events: auto; --ag-origin-x: 0%; --ag-origin-y: 0%; }`,
  `:where(#${SSH_MENU_ID}) { border-radius: 8px; border: 1px solid var(--border, rgba(148, 163, 184, 0.24)); background: var(--card, #18181b); color: var(--foreground, #f4f4f5); box-shadow: 0 10px 28px -8px rgba(0, 0, 0, 0.45); font-size: 0.875rem; line-height: 1.25rem; }`,
  `:where(#${SSH_MENU_ID} .ag-ssh-menu-item) { display: flex; align-items: center; gap: 6px; width: 100%; padding: 4px 8px; border: 0; border-radius: 6px; background: transparent; color: var(--secondary-foreground, var(--foreground, #e4e4e7)); font: inherit; font-size: 0.8125rem; line-height: 1.25rem; text-align: left; cursor: pointer; }`,
  `:where(#${SSH_MENU_ID} .ag-ssh-menu-item:hover), :where(#${SSH_MENU_ID} .ag-ssh-menu-item:focus-visible) { background: var(--secondary, rgba(148, 163, 184, 0.16)); color: var(--foreground, #f4f4f5); outline: none; }`,
].join('\n');

const QUOTA_CAPSULE_SLOTS = new Set([
  'gemini_5h',
  'gemini_weekly',
  'claude_5h',
  'claude_weekly',
  'gpt_5h',
  'gpt_weekly',
]);

function estimateCapsuleSlotWidth(slotId, dense = false) {
  const id = String(slotId || '');
  if (QUOTA_CAPSULE_SLOTS.has(id)) return dense ? 64 : 68;
  if (id === 'tps' || id === 'stream_tps') return dense ? 52 : 54;
  if (id === 'context') return dense ? 44 : 46;
  if (id === 'session_cost' || id === 'total_tokens') return dense ? 46 : 48;
  if (id === 'ttft' || id === 'cache_hit') return dense ? 40 : 42;
  return dense ? 48 : 50;
}

function estimateCapsuleWidth(slots, { showMulti = true, hasUpdate = false, hasSwarm = true, dense = false } = {}) {
  const list = Array.isArray(slots) && slots.length ? slots : ['tps', 'ttft', 'context'];
  let slotsW = dense ? 12 : 14;
  for (let i = 0; i < list.length; i += 1) {
    slotsW += estimateCapsuleSlotWidth(list[i], dense);
    if (i > 0) slotsW += dense ? 15 : 17;
  }
  const multiW = showMulti ? (dense ? 70 : 74) : 0;
  const swarmW = hasSwarm ? 28 : 0;
  const updateW = hasUpdate ? 56 : 0;
  const hostGap = 2;
  const pieceCount = (showMulti ? 1 : 0) + 1 + (hasSwarm ? 1 : 0) + (hasUpdate ? 1 : 0);
  return multiW + slotsW + swarmW + updateW + Math.max(0, pieceCount - 1) * hostGap;
}

/**
 * Detect whether Antigravity's right auxiliary sidebar (Usage Monitor, Artifacts, Terminal, etc.)
 * is currently open and splitting the main content pane horizontally.
 */
export function detectAuxSidebarOpen(
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null
) {
  if (!doc || typeof doc.querySelector !== 'function') return false;
  const getStyle =
    typeof win?.getComputedStyle === 'function' ? win.getComputedStyle.bind(win) : null;
  const isElHidden = (el) => {
    if (!el) return true;
    if (el.hasAttribute?.('hidden') || el.getAttribute?.('aria-hidden') === 'true') return true;
    if (getStyle) {
      try {
        const cs = getStyle(el);
        if (cs?.display === 'none' || cs?.visibility === 'hidden') return true;
      } catch {}
    }
    return false;
  };
  try {
    const sash = doc.querySelector('[data-testid="aux-pane-sash"]');
    if (sash && !isElHidden(sash)) {
      const r = typeof sash.getBoundingClientRect === 'function' ? sash.getBoundingClientRect() : null;
      if (!r || r.width > 0 || r.height > 0) return true;
    }
  } catch {}
  try {
    const split = doc.querySelector('[data-testid="aux-pane-split"]');
    if (split && !isElHidden(split)) {
      if (split.getAttribute?.('data-ag-cs-aux-dual') === '1') return true;
      const children = split.children;
      if (children && children.length >= 2) {
        const last = children[children.length - 1];
        if (last && !isElHidden(last)) {
          const r =
            typeof last.getBoundingClientRect === 'function' ? last.getBoundingClientRect() : null;
          if (r && r.width > 40 && r.height > 40) return true;
        }
      }
    }
  } catch {}
  return false;
}

/**
 * Compute a deterministic, hysteresis-protected layout plan for the main desktop titlebar so the
 * project name and conversation name stay legible even when the right sidebar narrows the pane.
 */
export function computeTopbarTitlebarPlan({
  titlebarWidth = 1280,
  contentStart = 12,
  rightSiblingsWidth = 64,
  rightPad = 8,
  sshVisible = false,
  hasTwoPartBreadcrumb = false,
  auxOpen = false,
  showMulti = true,
  hasUpdate = false,
  hasSwarm = true,
  slots = ['tps', 'ttft', 'context'],
  currentStacked = false,
  currentSshCompact = 'full',
} = {}) {
  const tbW = Math.max(0, Number(titlebarWidth) || 0);
  const budget = Math.max(0, tbW - contentStart - rightSiblingsWidth - rightPad);
  const slotList = Array.isArray(slots) && slots.length ? slots : ['tps', 'ttft', 'context'];
  const slotCount = slotList.length;

  const estWideW = estimateCapsuleWidth(slotList, { showMulti, hasUpdate, hasSwarm, dense: false });
  const estDenseW = estimateCapsuleWidth(slotList, { showMulti, hasUpdate, hasSwarm, dense: true });
  const estCompactW = estimateCapsuleWidth(slotList.slice(0, 2), {
    showMulti,
    hasUpdate,
    hasSwarm,
    dense: true,
  });

  const sshFullW = sshVisible ? 196 : 0;
  const sshCompactW = sshVisible ? 142 : 0;
  const sshIconW = sshVisible ? 44 : 0;

  const singleLineRem = budget - sshFullW - estWideW;
  let stackBreadcrumb = false;
  if (hasTwoPartBreadcrumb) {
    if (auxOpen && tbW < 1320) {
      stackBreadcrumb = true;
    } else if (currentStacked) {
      stackBreadcrumb = singleLineRem < 480;
    } else {
      stackBreadcrumb = singleLineRem < 440;
    }
  }

  const capsuleDense = Boolean(
    hasTwoPartBreadcrumb && (auxOpen || stackBreadcrumb || singleLineRem < 360)
  );
  const activeWideW = capsuleDense ? estDenseW : estWideW;

  let sshCompactMode = 'full';
  if (sshVisible) {
    if (!hasTwoPartBreadcrumb) {
      const remNoBc = budget - activeWideW;
      if (remNoBc < 96) sshCompactMode = 'icon';
      else if (remNoBc < 188) sshCompactMode = 'compact';
      else sshCompactMode = 'full';
    } else {
      const remWithFull = budget - sshFullW - activeWideW;
      const fullKeep = stackBreadcrumb ? 300 : 410;
      const fullEnter = stackBreadcrumb ? 324 : 434;
      const remWithCompactAndCompactCap = budget - sshCompactW - estCompactW;
      const iconExit = 244;
      const iconEnter = 216;

      if (currentSshCompact === 'full') {
        if (remWithFull >= fullKeep) {
          sshCompactMode = 'full';
        } else if (remWithCompactAndCompactCap >= iconEnter) {
          sshCompactMode = 'compact';
        } else {
          sshCompactMode = 'icon';
        }
      } else if (currentSshCompact === 'compact') {
        if (remWithFull >= fullEnter) {
          sshCompactMode = 'full';
        } else if (remWithCompactAndCompactCap < iconEnter) {
          sshCompactMode = 'icon';
        } else {
          sshCompactMode = 'compact';
        }
      } else {
        if (remWithFull >= fullEnter) {
          sshCompactMode = 'full';
        } else if (remWithCompactAndCompactCap >= iconExit) {
          sshCompactMode = 'compact';
        } else {
          sshCompactMode = 'icon';
        }
      }
    }
  }

  const sshReserve = sshVisible
    ? sshCompactMode === 'icon'
      ? sshIconW + 4
      : sshCompactMode === 'compact'
        ? sshCompactW + 6
        : sshFullW
    : 0;

  // Preserve exact legacy measurement when neither 2-part breadcrumb nor SSH switcher is active
  if (!hasTwoPartBreadcrumb && !sshVisible) {
    return {
      stackBreadcrumb: false,
      capsuleDense: false,
      sshCompactMode: 'full',
      capsuleAvailWidth: budget - 180,
      sshReserve: 0,
      minTitleReserve: 180,
      extraCapsuleWidth: 0,
    };
  }

  const minTitleReserve = hasTwoPartBreadcrumb ? (stackBreadcrumb ? 248 : 300) : 160;
  const assumedWide =
    256 +
    (slotCount > 3 ? (slotCount - 3) * 58 : 0) +
    (hasUpdate ? 52 : 0) -
    (showMulti ? 0 : 76);
  const extraCapsuleWidth = Math.max(0, activeWideW - assumedWide);
  const capsuleAvailWidth = budget - sshReserve - minTitleReserve - extraCapsuleWidth;

  return {
    stackBreadcrumb,
    capsuleDense,
    sshCompactMode,
    capsuleAvailWidth,
    sshReserve,
    minTitleReserve,
    extraCapsuleWidth,
  };
}

function findLowestCommonAncestorWithin(a, b, boundary) {
  if (!a || !b) return null;
  const ancestors = new Set();
  let cur = a;
  while (cur) {
    ancestors.add(cur);
    if (cur === boundary) break;
    cur = cur.parentElement;
  }
  cur = b;
  while (cur) {
    if (ancestors.has(cur)) return cur;
    if (cur === boundary) break;
    cur = cur.parentElement;
  }
  return null;
}

function directChildContaining(parent, target) {
  let cur = target;
  while (cur && cur.parentElement && cur.parentElement !== parent) {
    cur = cur.parentElement;
  }
  return cur && cur.parentElement === parent ? cur : null;
}

function serializeSvgElementToMaskUrl(svgEl) {
  if (!svgEl) return '';
  let raw = '';
  if (typeof svgEl.outerHTML === 'string' && svgEl.outerHTML.trim().startsWith('<svg')) {
    raw = svgEl.outerHTML.trim();
  } else {
    const viewBox = svgEl.getAttribute?.('viewBox') || '0 -960 960 960';
    const parts = [];
    const collect = (node) => {
      for (const ch of node?.children || []) {
        const tag = String(ch.tagName || '').toLowerCase();
        if (tag === 'path') {
          const d = ch.getAttribute?.('d');
          if (d) {
            const stroke = ch.getAttribute?.('stroke');
            const fill = ch.getAttribute?.('fill');
            const sw = ch.getAttribute?.('stroke-width');
            const attrs = [`d="${d.replace(/"/g, '&quot;')}"`];
            if (stroke && stroke !== 'none') {
              attrs.push('stroke="#000"');
              if (sw) attrs.push(`stroke-width="${sw}"`);
              attrs.push('stroke-linecap="round"', 'stroke-linejoin="round"');
            }
            if (fill === 'none') attrs.push('fill="none"');
            else attrs.push('fill="#000"');
            parts.push(`<path ${attrs.join(' ')}/>`);
          }
        } else {
          collect(ch);
        }
      }
    };
    collect(svgEl);
    if (parts.length) {
      raw = `<svg xmlns="${SVG_NS}" viewBox="${viewBox}">${parts.join('')}</svg>`;
    }
  }
  if (!raw || !/<(?:path|rect|circle|polygon|polyline|line)\b/i.test(raw)) return '';
  const openTagEnd = raw.indexOf('>');
  if (openTagEnd < 0) return '';
  let openTag = raw
    .slice(0, openTagEnd + 1)
    .replace(/\s+(?:width|height|class|style|aria-[a-z-]+|data-[a-z-]+)="[^"]*"/gi, '');
  if (!/\bxmlns=/i.test(openTag)) {
    openTag = openTag.replace(/^<svg\b/i, `<svg xmlns="${SVG_NS}"`);
  }
  const normalized = (openTag + raw.slice(openTagEnd + 1)).replace(/currentColor/gi, '#000');
  return `url("data:image/svg+xml,${encodeURIComponent(normalized)}")`;
}

export function resolveSidebarFolderMaskUrl(doc, projectName = '') {
  if (!doc || typeof doc.querySelectorAll !== 'function') return '';
  const targetName = String(projectName || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const headers = Array.from(doc.querySelectorAll('[data-testid="project-header"]'));
  const pickSvgFromHeader = (hdr) => {
    if (!hdr || typeof hdr.querySelector !== 'function') return null;
    return (
      hdr.querySelector('[data-testid="project-header-icon"] svg') ||
      hdr.querySelector('svg') ||
      null
    );
  };
  if (targetName && headers.length) {
    for (let i = 0; i < headers.length; i += 1) {
      const hdr = headers[i];
      const text = String(hdr.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (text === targetName || text.startsWith(`${targetName} `)) {
        const maskUrl = serializeSvgElementToMaskUrl(pickSvgFromHeader(hdr));
        if (maskUrl) return maskUrl;
      }
    }
  }
  for (let i = 0; i < headers.length; i += 1) {
    const maskUrl = serializeSvgElementToMaskUrl(pickSvgFromHeader(headers[i]));
    if (maskUrl) return maskUrl;
  }
  return '';
}

function isIconOnlyToolbarButton(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toLowerCase();
  const role = String(el.getAttribute?.('role') || '').toLowerCase();
  if (tag !== 'button' && role !== 'button') return false;
  const hasSvg = Boolean(el.querySelector?.('svg'));
  if (!hasSvg) return false;
  const text = String(el.textContent || '').replace(/\s+/g, '').trim();
  return text.length === 0;
}

export function clearBreadcrumbLayoutAttrs(root, { includeRightCluster = false } = {}) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const clearEl = (el) => {
    if (!el) return;
    el.removeAttribute?.('data-ag-bc-layout');
    el.removeAttribute?.('data-ag-bc-has-ssh');
    el.removeAttribute?.('data-ag-bc-has-trailing');
    el.removeAttribute?.('data-ag-bc-role');
    el.removeAttribute?.('data-ag-bc-seg');
    if (includeRightCluster) {
      el.removeAttribute?.('data-ag-tb-right');
      el.removeAttribute?.('data-ag-tb-icon-group');
      el.removeAttribute?.('data-ag-tb-icon-btn');
    }
    if (el.style?.removeProperty) {
      el.style.removeProperty('--ag-bc-folder-mask');
    } else if (el.style && '--ag-bc-folder-mask' in el.style) {
      delete el.style['--ag-bc-folder-mask'];
    }
  };
  clearEl(root);
  const sel = includeRightCluster
    ? '[data-ag-bc-layout], [data-ag-bc-role], [data-ag-bc-seg], [data-ag-bc-has-ssh], [data-ag-bc-has-trailing], [data-ag-tb-right], [data-ag-tb-icon-group], [data-ag-tb-icon-btn]'
    : '[data-ag-bc-layout], [data-ag-bc-role], [data-ag-bc-seg], [data-ag-bc-has-ssh], [data-ag-bc-has-trailing]';
  const marked = root.querySelectorAll(sel);
  for (let i = 0; i < marked.length; i += 1) {
    clearEl(marked[i]);
  }
}

/**
 * Non-destructively normalize the desktop titlebar's right action cluster so our swarm icon button
 * and Antigravity's native icon buttons (`⋮`, `▤`, etc.) share identical 28×28 sizing and 4px gaps.
 */
export function syncTitlebarRightClusterLayout({
  titlebar = null,
  rightGroup = null,
  capsuleHostEl = null,
} = {}) {
  if (!titlebar || !rightGroup || rightGroup === titlebar) {
    return { iconButtonCount: 0 };
  }
  if (rightGroup.getAttribute?.('data-ag-tb-right') !== '1') {
    rightGroup.setAttribute?.('data-ag-tb-right', '1');
  }

  const desiredGroups = new Set();
  const desiredBtns = new Set();
  const children = Array.from(rightGroup.children || []);
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (!child || child === capsuleHostEl || child.id === 'ag-usage-monitor-capsule') continue;
    if (isIconOnlyToolbarButton(child)) {
      desiredBtns.add(child);
      continue;
    }
    const tag = String(child.tagName || '').toLowerCase();
    if (tag === 'div' || tag === 'span') {
      const subChildren = Array.from(child.children || []);
      if (subChildren.length > 0 && subChildren.every((c) => isIconOnlyToolbarButton(c))) {
        desiredGroups.add(child);
        for (let j = 0; j < subChildren.length; j += 1) {
          desiredBtns.add(subChildren[j]);
        }
      }
    }
  }

  const stale = rightGroup.querySelectorAll?.('[data-ag-tb-icon-group], [data-ag-tb-icon-btn]') || [];
  for (let i = 0; i < stale.length; i += 1) {
    const node = stale[i];
    if (!desiredGroups.has(node)) node.removeAttribute?.('data-ag-tb-icon-group');
    if (!desiredBtns.has(node)) node.removeAttribute?.('data-ag-tb-icon-btn');
  }
  for (const grp of desiredGroups) {
    if (grp.getAttribute?.('data-ag-tb-icon-group') !== '1') {
      grp.setAttribute?.('data-ag-tb-icon-group', '1');
    }
  }
  for (const btn of desiredBtns) {
    if (btn.getAttribute?.('data-ag-tb-icon-btn') !== '1') {
      btn.setAttribute?.('data-ag-tb-icon-btn', '1');
    }
  }

  return { iconButtonCount: desiredBtns.size };
}

/**
 * Non-destructively annotate Antigravity's native titlebar breadcrumb (`[data-testid="breadcrumb-segment"]`)
 * so CSS can switch cleanly between inline and 2-line stacked mode without reparenting React DOM nodes.
 */
export function syncTitlebarBreadcrumbLayout({
  titlebar = null,
  leftContainer = null,
  sshHostEl = null,
  sshVisible = false,
  stacked = false,
} = {}) {
  if (!titlebar || typeof titlebar.querySelectorAll !== 'function') {
    return { segmentCount: 0, mode: 'none' };
  }
  const segs = Array.from(titlebar.querySelectorAll('[data-testid="breadcrumb-segment"]'));
  if (segs.length !== 2) {
    clearBreadcrumbLayoutAttrs(titlebar);
    return { segmentCount: segs.length, mode: 'none' };
  }

  const projSeg = segs[0];
  const titleSeg = segs[1];
  const bcRoot = findLowestCommonAncestorWithin(projSeg, titleSeg, titlebar);
  if (!bcRoot) {
    clearBreadcrumbLayoutAttrs(titlebar);
    return { segmentCount: segs.length, mode: 'none' };
  }

  const projItem = directChildContaining(bcRoot, projSeg);
  const titleItem = directChildContaining(bcRoot, titleSeg);
  if (!projItem || !titleItem || projItem === titleItem) {
    clearBreadcrumbLayoutAttrs(titlebar);
    return { segmentCount: segs.length, mode: 'none' };
  }

  // Ensure native hover tooltips reveal full project/conversation text if truncated
  const projText = String(projSeg.textContent || '').replace(/\s+/g, ' ').trim();
  const titleText = String(titleSeg.textContent || '').replace(/\s+/g, ' ').trim();
  if (projText && (!projSeg.getAttribute?.('title') || projSeg.getAttribute?.('data-ag-auto-title') === '1')) {
    projSeg.setAttribute?.('title', projText);
    projSeg.setAttribute?.('data-ag-auto-title', '1');
  }
  if (titleText && (!titleSeg.getAttribute?.('title') || titleSeg.getAttribute?.('data-ag-auto-title') === '1')) {
    titleSeg.setAttribute?.('title', titleText);
    titleSeg.setAttribute?.('data-ag-auto-title', '1');
  }

  const children = Array.from(bcRoot.children || []);
  const projIdx = children.indexOf(projItem);
  const titleIdx = children.indexOf(titleItem);
  if (projIdx < 0 || titleIdx < 0 || projIdx >= titleIdx) {
    clearBreadcrumbLayoutAttrs(titlebar);
    return { segmentCount: segs.length, mode: 'none' };
  }

  const desiredRoles = new Map();
  desiredRoles.set(projItem, 'project');
  desiredRoles.set(titleItem, 'title');

  let hasTrailing = false;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (!child || child === sshHostEl || child === projItem || child === titleItem) continue;
    if (i > projIdx && i < titleIdx) {
      desiredRoles.set(child, 'sep');
    } else if (i > titleIdx) {
      desiredRoles.set(child, 'trailing');
      hasTrailing = true;
    }
  }

  // Also detect separators wrapped inside projItem (trailing after projSeg) or titleItem (leading before titleSeg)
  if (projItem !== projSeg) {
    const projChildren = Array.from(projItem.children || []);
    const segBranch = directChildContaining(projItem, projSeg);
    const segIdx = projChildren.indexOf(segBranch);
    if (segIdx >= 0) {
      for (let i = segIdx + 1; i < projChildren.length; i += 1) {
        if (projChildren[i]) desiredRoles.set(projChildren[i], 'sep');
      }
    }
  }
  if (titleItem !== titleSeg) {
    const titleChildren = Array.from(titleItem.children || []);
    const segBranch = directChildContaining(titleItem, titleSeg);
    const segIdx = titleChildren.indexOf(segBranch);
    if (segIdx > 0) {
      for (let i = 0; i < segIdx; i += 1) {
        if (titleChildren[i]) desiredRoles.set(titleChildren[i], 'sep');
      }
    }
  }

  // Clean up any stale attributes on elements outside the active set
  const staleNodes = titlebar.querySelectorAll(
    '[data-ag-bc-layout], [data-ag-bc-role], [data-ag-bc-seg], [data-ag-bc-has-ssh], [data-ag-bc-has-trailing]'
  );
  for (let i = 0; i < staleNodes.length; i += 1) {
    const node = staleNodes[i];
    if (node !== bcRoot) {
      node.removeAttribute?.('data-ag-bc-layout');
      node.removeAttribute?.('data-ag-bc-has-ssh');
      node.removeAttribute?.('data-ag-bc-has-trailing');
    }
    if (!desiredRoles.has(node)) {
      node.removeAttribute?.('data-ag-bc-role');
    }
    if (node !== projSeg && node !== titleSeg) {
      node.removeAttribute?.('data-ag-bc-seg');
      if (node.style?.removeProperty) {
        node.style.removeProperty('--ag-bc-folder-mask');
      }
    }
  }

  if (projSeg.getAttribute?.('data-ag-bc-seg') !== 'project') {
    projSeg.setAttribute?.('data-ag-bc-seg', 'project');
  }
  if (titleSeg.getAttribute?.('data-ag-bc-seg') !== 'title') {
    titleSeg.setAttribute?.('data-ag-bc-seg', 'title');
  }
  const ownerDoc = titlebar.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const sidebarFolderMask = resolveSidebarFolderMaskUrl(ownerDoc, projText);
  if (sidebarFolderMask) {
    if (projSeg.style?.setProperty) {
      if (projSeg.style.getPropertyValue?.('--ag-bc-folder-mask') !== sidebarFolderMask) {
        projSeg.style.setProperty('--ag-bc-folder-mask', sidebarFolderMask);
      }
    } else if (projSeg.style) {
      projSeg.style['--ag-bc-folder-mask'] = sidebarFolderMask;
    }
  } else if (projSeg.style?.removeProperty) {
    projSeg.style.removeProperty('--ag-bc-folder-mask');
  } else if (projSeg.style && '--ag-bc-folder-mask' in projSeg.style) {
    delete projSeg.style['--ag-bc-folder-mask'];
  }

  const sharesSshParent = Boolean(
    bcRoot === leftContainer || (sshHostEl && sshHostEl.parentElement === bcRoot)
  );
  const mode = stacked ? (sharesSshParent ? 'stacked-grid' : 'stacked-col') : 'inline';

  if (bcRoot.getAttribute?.('data-ag-bc-layout') !== mode) {
    bcRoot.setAttribute?.('data-ag-bc-layout', mode);
  }
  if (mode === 'stacked-grid') {
    const sshFlag = sshVisible ? '1' : '0';
    const trailFlag = hasTrailing ? '1' : '0';
    if (bcRoot.getAttribute?.('data-ag-bc-has-ssh') !== sshFlag) {
      bcRoot.setAttribute?.('data-ag-bc-has-ssh', sshFlag);
    }
    if (bcRoot.getAttribute?.('data-ag-bc-has-trailing') !== trailFlag) {
      bcRoot.setAttribute?.('data-ag-bc-has-trailing', trailFlag);
    }
  } else {
    bcRoot.removeAttribute?.('data-ag-bc-has-ssh');
    bcRoot.removeAttribute?.('data-ag-bc-has-trailing');
  }

  for (const [node, role] of desiredRoles.entries()) {
    if (node.getAttribute?.('data-ag-bc-role') !== role) {
      node.setAttribute?.('data-ag-bc-role', role);
    }
  }

  return { segmentCount: segs.length, mode, bcRoot };
}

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
  triggerLeft.className = 'ag-ssh-left flex items-center gap-2 min-w-0 flex-1';

  const triggerTerminalIcon = createNativeMaterialSvg(
    doc,
    'terminal',
    14,
    'shrink-0 text-muted-foreground'
  );
  const triggerLabelSpan = doc.createElement('span');
  triggerLabelSpan.className = 'ag-ssh-label truncate text-left flex-1';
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

  function updateHostLabel(hostName, compactMode = 'full') {
    const raw = String(hostName || '').trim();
    const cleanHost = raw.replace(/^SSH\s*[:·]\s*/i, '').trim();
    const hasDistinctHost = Boolean(cleanHost && !/^SSH$/i.test(cleanHost));
    currentCleanHost = hasDistinctHost ? cleanHost : '';
    const fullLabel = hasDistinctHost ? `SSH: ${cleanHost}` : 'SSH';
    const mode = compactMode === 'icon' || compactMode === 'compact' ? compactMode : 'full';
    const displayLabel = mode === 'compact' && hasDistinctHost ? cleanHost : fullLabel;
    if (triggerLabelSpan.textContent !== displayLabel) {
      triggerLabelSpan.textContent = displayLabel;
    }
    if (triggerBtn.getAttribute('title') !== fullLabel) {
      triggerBtn.setAttribute('title', fullLabel);
    }
    if (triggerBtn.getAttribute('aria-label') !== fullLabel) {
      triggerBtn.setAttribute('aria-label', fullLabel);
    }
    if (mode === 'full') {
      hostEl.removeAttribute('data-compact');
    } else if (hostEl.getAttribute('data-compact') !== mode) {
      hostEl.setAttribute('data-compact', mode);
    }
    const statusText = hasDistinctHost ? `Connected to ${cleanHost}` : 'Connected via SSH';
    if (statusTextSpan.textContent !== statusText) {
      statusTextSpan.textContent = statusText;
    }
    return { cleanHost, hasDistinctHost, displayLabel, fullLabel, compactMode: mode };
  }

  function hideHost() {
    closeMenu({ restoreFocus: false });
    if (!hostEl.hasAttribute('hidden')) {
      hostEl.setAttribute('hidden', '');
    }
  }

  function sync({ hostName, leftContainer, compactMode = 'full', onNeedsRecheck = null } = {}) {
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

    const { cleanHost, hasDistinctHost } = updateHostLabel(hostName, compactMode);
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
