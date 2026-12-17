/**
 * @fileoverview Theme accent palette & panel font-scale appearance engine.
 * Applies CSS custom properties cleanly to Sidebar `:root` and Shadow DOM hosts,
 * while strictly isolating `#ag-usage-monitor-capsule` from font scaling.
 */

import {
  EFFICIENCY_COMPARE_MSG_TYPES,
  PERF_TELEMETRY_MSG_TYPES,
} from '../../shared/window-bridge-protocol.mjs';

export const THEME_ACCENT_PRESETS = Object.freeze([
  { key: 'host', labelKey: 'settings.gen.accentHost', cssColor: '' },
  { key: 'blue', labelKey: 'settings.gen.accentBlue', cssColor: 'hsl(217 84% 53%)' },
  { key: 'emerald', labelKey: 'settings.gen.accentEmerald', cssColor: 'hsl(152 66% 39%)' },
  { key: 'amber', labelKey: 'settings.gen.accentAmber', cssColor: 'hsl(34 88% 46%)' },
  { key: 'violet', labelKey: 'settings.gen.accentViolet', cssColor: 'hsl(262 76% 58%)' },
  { key: 'cyan', labelKey: 'settings.gen.accentCyan', cssColor: 'hsl(191 82% 41%)' },
  { key: 'rose', labelKey: 'settings.gen.accentRose', cssColor: 'hsl(346 78% 54%)' },
]);

export const FONT_SCALE_FACTORS = Object.freeze({
  sm: 0.92,
  md: 1,
  lg: 1.14,
  xl: 1.28,
});

export const PANEL_SCALE_FACTORS = Object.freeze({
  sm: 1,
  md: 1,
  lg: 1.09,
  xl: 1.18,
});

export function normalizeClientThemeAccent(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  return THEME_ACCENT_PRESETS.some((p) => p.key === val) ? val : 'host';
}

export function normalizeClientFontScale(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(FONT_SCALE_FACTORS, val) ? val : 'md';
}

export function normalizeClientModernUi(raw) {
  if (raw === undefined || raw === null || raw === '') return true;
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'false' || lower === '0' || lower === 'off') return false;
    if (lower === 'true' || lower === '1' || lower === 'on') return true;
    return true;
  }
  return Boolean(raw);
}

export function resolveSettingsModernUi(settings) {
  if (!settings || typeof settings !== 'object') return true;
  if (settings.modernUi !== undefined) {
    return normalizeClientModernUi(settings.modernUi);
  }
  if (settings.experimentalModernUi !== undefined) {
    return normalizeClientModernUi(settings.experimentalModernUi);
  }
  return true;
}

/**
 * Check whether `el` (or its Shadow DOM host / document root) is currently under `[data-modern-ui="true"]`.
 *
 * @param {Node | null | undefined} el
 * @returns {boolean}
 */
export function isModernUiActiveForElement(el) {
  let cur = el || null;
  while (cur) {
    if (typeof cur.getAttribute === 'function' && cur.getAttribute('data-modern-ui') === 'true') {
      return true;
    }
    if (cur.parentNode) {
      cur = cur.parentNode;
    } else if (cur.host) {
      cur = cur.host;
    } else {
      break;
    }
  }
  if (typeof document !== 'undefined' && document.documentElement) {
    return document.documentElement.getAttribute?.('data-modern-ui') === 'true';
  }
  return false;
}

const LIGHT_THEME_CLASSES = new Set([
  'light',
  'vs-light',
  'vscode-light',
  'hc-light',
  'vscode-high-contrast-light',
]);

const DARK_THEME_CLASSES = new Set([
  'dark',
  'vs-dark',
  'vscode-dark',
  'hc-black',
  'vscode-high-contrast',
]);

function hslToRgb(hDeg, sPct, lPct) {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  const s = Math.max(0, Math.min(1, sPct / 100));
  const l = Math.max(0, Math.min(1, lPct / 100));
  if (s === 0) {
    const v = l * 255;
    return [v, v, v];
  }
  const hue2rgb = (p, q, t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    hue2rgb(p, q, h + 1 / 3) * 255,
    hue2rgb(p, q, h) * 255,
    hue2rgb(p, q, h - 1 / 3) * 255,
  ];
}

function parseAlphaToken(rawAlpha) {
  if (rawAlpha == null || rawAlpha === '') return 1;
  const str = String(rawAlpha).trim();
  if (!str) return 1;
  if (str.endsWith('%')) {
    const pct = parseFloat(str);
    return Number.isFinite(pct) ? pct / 100 : 1;
  }
  const num = parseFloat(str);
  return Number.isFinite(num) ? num : 1;
}

/**
 * Parse `#hex`, `rgb()/rgba()`, or `hsl()/hsla()` into perceptual luminance `[0, 1]`.
 * Returns `null` when transparent (`alpha <= 0.15`) or unparseable.
 *
 * @param {string | null | undefined} rawColor
 * @returns {number | null}
 */
export function parseCssColorLuminance(rawColor) {
  const str = String(rawColor ?? '').trim().toLowerCase();
  if (!str || str === 'transparent' || str === 'none' || str === 'inherit' || str === 'initial') {
    return null;
  }

  if (str.startsWith('#')) {
    const hex = str.slice(1);
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 1;
    if (hex.length === 3 || hex.length === 4) {
      r = parseInt(hex[0] + hex[0], 16);
      g = parseInt(hex[1] + hex[1], 16);
      b = parseInt(hex[2] + hex[2], 16);
      if (hex.length === 4) a = parseInt(hex[3] + hex[3], 16) / 255;
    } else if (hex.length === 6 || hex.length === 8) {
      r = parseInt(hex.slice(0, 2), 16);
      g = parseInt(hex.slice(2, 4), 16);
      b = parseInt(hex.slice(4, 6), 16);
      if (hex.length === 8) a = parseInt(hex.slice(6, 8), 16) / 255;
    } else {
      return null;
    }
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || a <= 0.15) {
      return null;
    }
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }

  const rgbMatch = str.match(/^rgba?\(([^)]+)\)$/);
  if (rgbMatch) {
    const body = rgbMatch[1].trim();
    const [channelsPart, slashAlpha] = body.split('/');
    const parts = channelsPart
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean);
    if (parts.length < 3) return null;
    const parseChan = (tok) =>
      tok.endsWith('%') ? (parseFloat(tok) / 100) * 255 : parseFloat(tok);
    const r = parseChan(parts[0]);
    const g = parseChan(parts[1]);
    const b = parseChan(parts[2]);
    const a = slashAlpha !== undefined ? parseAlphaToken(slashAlpha) : parseAlphaToken(parts[3]);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || a <= 0.15) {
      return null;
    }
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }

  const hslMatch = str.match(/^hsla?\(([^)]+)\)$/);
  if (hslMatch) {
    const body = hslMatch[1].trim();
    const [channelsPart, slashAlpha] = body.split('/');
    const parts = channelsPart
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean);
    if (parts.length < 3) return null;
    const h = parseFloat(parts[0]);
    const s = parseFloat(parts[1]);
    const l = parseFloat(parts[2]);
    const a = slashAlpha !== undefined ? parseAlphaToken(slashAlpha) : parseAlphaToken(parts[3]);
    if (!Number.isFinite(h) || !Number.isFinite(s) || !Number.isFinite(l) || a <= 0.15) {
      return null;
    }
    const [r, g, b] = hslToRgb(h, s, l);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }

  return null;
}

function readStyleProp(el, cs, prop) {
  if (prop.startsWith('--')) {
    const inlineVal =
      typeof el?.style?.getPropertyValue === 'function'
        ? el.style.getPropertyValue(prop)
        : el?.style?.[prop];
    if (inlineVal && String(inlineVal).trim()) return String(inlineVal).trim();
    const compVal = cs?.getPropertyValue?.(prop);
    return compVal ? String(compVal).trim() : '';
  }
  const inlineVal = el?.style?.[prop];
  if (inlineVal && String(inlineVal).trim()) return String(inlineVal).trim();
  const compVal = cs?.[prop];
  return compVal ? String(compVal).trim() : '';
}

/**
 * Detect whether the active host surface is `'light'` or `'dark'`.
 * Inspects explicit Antigravity / VS Code theme classes & attributes first,
 * then actual computed surface/text luminance, then `prefers-color-scheme`.
 *
 * @param {HTMLElement | null | undefined} [targetEl]
 * @returns {'light' | 'dark'}
 */
export function detectHostColorScheme(targetEl = null) {
  const doc = typeof document !== 'undefined' ? document : null;
  const win = typeof window !== 'undefined' ? window : null;
  let workbenchEl = null;
  try {
    workbenchEl =
      typeof doc?.querySelector === 'function' ? doc.querySelector('.monaco-workbench') : null;
  } catch {
    workbenchEl = null;
  }

  const candidates = [];
  for (const el of [doc?.body, doc?.documentElement, workbenchEl, targetEl]) {
    if (el && !candidates.includes(el)) {
      candidates.push(el);
    }
  }

  // 1. Explicit host theme attributes & class tokens (never read our own data-color-scheme)
  for (const el of candidates) {
    const vscodeKind = String(el.getAttribute?.('data-vscode-theme-kind') || '')
      .trim()
      .toLowerCase();
    if (vscodeKind) {
      if (vscodeKind.includes('light')) return 'light';
      if (vscodeKind.includes('dark') || vscodeKind.includes('high-contrast')) return 'dark';
    }
    const dataTheme = String(
      el.getAttribute?.('data-theme') || el.getAttribute?.('data-color-mode') || ''
    )
      .trim()
      .toLowerCase();
    if (dataTheme === 'light' || dataTheme.endsWith('-light')) return 'light';
    if (dataTheme === 'dark' || dataTheme.endsWith('-dark')) return 'dark';

    const rawCls = typeof el.className === 'string' ? el.className : '';
    if (rawCls) {
      const tokens = rawCls.trim().toLowerCase().split(/\s+/);
      for (const tok of tokens) {
        if (LIGHT_THEME_CLASSES.has(tok)) return 'light';
        if (DARK_THEME_CLASSES.has(tok)) return 'dark';
      }
    }
  }

  // 2. Computed / inline surface background luminance
  const bgTargets = [];
  for (const el of [targetEl, doc?.body, doc?.documentElement, workbenchEl]) {
    if (el && !bgTargets.includes(el)) {
      bgTargets.push(el);
    }
  }
  const bgProps = [
    '--background',
    '--card',
    '--vscode-sideBar-background',
    '--vscode-editor-background',
    'backgroundColor',
  ];
  const computedStyles = new Array(bgTargets.length);
  for (let i = 0; i < bgTargets.length; i += 1) {
    const el = bgTargets[i];
    let cs = null;
    try {
      cs = typeof win?.getComputedStyle === 'function' ? win.getComputedStyle(el) : null;
    } catch {
      cs = null;
    }
    computedStyles[i] = cs;
    for (const prop of bgProps) {
      const lum = parseCssColorLuminance(readStyleProp(el, cs, prop));
      if (lum !== null) {
        return lum > 0.52 ? 'light' : 'dark';
      }
    }
  }

  // 3. Computed / inline foreground text luminance
  const fgProps = ['--foreground', '--vscode-foreground', '--vscode-editor-foreground', 'color'];
  for (let i = 0; i < bgTargets.length; i += 1) {
    const el = bgTargets[i];
    const cs = computedStyles[i];
    for (const prop of fgProps) {
      const lum = parseCssColorLuminance(readStyleProp(el, cs, prop));
      if (lum !== null) {
        return lum < 0.48 ? 'light' : 'dark';
      }
    }
  }

  // 4. OS media query fallback
  try {
    if (win?.matchMedia?.('(prefers-color-scheme: dark)')?.matches) {
      return 'dark';
    }
  } catch {
    // ignore matchMedia errors
  }

  return 'light';
}

function setAttrIfChanged(el, name, value) {
  if (!el || typeof el.setAttribute !== 'function') return;
  if (typeof el.getAttribute === 'function' && el.getAttribute(name) === value) return;
  el.setAttribute(name, value);
}

function removeAttrIfPresent(el, name) {
  if (!el || typeof el.removeAttribute !== 'function') return;
  if (typeof el.hasAttribute === 'function' && !el.hasAttribute(name)) return;
  el.removeAttribute(name);
}

function setOrClearStyleVar(el, propName, value) {
  if (!el || !el.style) return;
  const cur =
    typeof el.style.getPropertyValue === 'function'
      ? el.style.getPropertyValue(propName)
      : el.style[propName] || '';
  if (value) {
    if (cur === value) return;
    if (typeof el.style.setProperty === 'function') {
      el.style.setProperty(propName, value);
    } else {
      el.style[propName] = value;
    }
  } else if (cur) {
    if (typeof el.style.removeProperty === 'function') {
      el.style.removeProperty(propName);
    } else if (typeof el.style.setProperty === 'function') {
      el.style.setProperty(propName, '');
    } else {
      el.style[propName] = '';
    }
  }
}

/**
 * Synchronize theme accent, host color scheme polarity, and (optionally) font scale tokens
 * onto a root/host element.
 *
 * @param {HTMLElement | null | undefined} targetEl
 * @param {object | null | undefined} settings
 * @param {{ includeFontScale?: boolean }} [options]
 */
export function applyAppearanceToRoot(
  targetEl,
  settings,
  { includeFontScale = true, colorScheme: precomputedColorScheme = '' } = {}
) {
  if (!targetEl || !targetEl.style) return;
  const accentKey = normalizeClientThemeAccent(settings?.themeAccent);
  const preset = THEME_ACCENT_PRESETS.find((p) => p.key === accentKey) || THEME_ACCENT_PRESETS[0];

  if (preset.key !== 'host' && preset.cssColor) {
    setOrClearStyleVar(targetEl, '--user-accent-primary', preset.cssColor);
    setOrClearStyleVar(targetEl, '--user-accent-contrast', '#ffffff');
  } else {
    setOrClearStyleVar(targetEl, '--user-accent-primary', '');
    setOrClearStyleVar(targetEl, '--user-accent-contrast', '');
  }
  setAttrIfChanged(targetEl, 'data-accent', preset.key);

  const colorScheme = precomputedColorScheme || detectHostColorScheme(targetEl);
  setAttrIfChanged(targetEl, 'data-color-scheme', colorScheme);

  const isModernUi = resolveSettingsModernUi(settings);
  if (isModernUi) {
    setAttrIfChanged(targetEl, 'data-modern-ui', 'true');
  } else {
    removeAttrIfPresent(targetEl, 'data-modern-ui');
  }

  if (includeFontScale) {
    const scaleKey = normalizeClientFontScale(settings?.fontScale);
    const factor = FONT_SCALE_FACTORS[scaleKey] ?? 1;
    const panelFactor = PANEL_SCALE_FACTORS[scaleKey] ?? 1;
    setOrClearStyleVar(targetEl, '--ui-font-scale', factor === 1 ? '' : String(factor));
    setOrClearStyleVar(targetEl, '--ui-panel-scale', panelFactor === 1 ? '' : String(panelFactor));
    setAttrIfChanged(targetEl, 'data-font-scale', scaleKey);
  } else {
    setOrClearStyleVar(targetEl, '--ui-font-scale', '');
    setOrClearStyleVar(targetEl, '--ui-panel-scale', '');
    removeAttrIfPresent(targetEl, 'data-font-scale');
  }

  // Obsidian Prism Optical Theme & Motion Attributes (unified across Sidebar, Capsule, Portal, Standalone)
  const prismPalette = settings?.prismPalette === 'warm' ? 'warm' : 'obsidian';
  const prismLightPreset = settings?.prismLightPreset === 'alabaster' ? 'alabaster' : 'crystal';
  const prismAccent = ['follow', 'cobalt', 'iris', 'amber', 'mono'].includes(settings?.prismAccentTone)
    ? settings.prismAccentTone
    : 'follow';
  const prismCorners = ['sharp', 'balanced', 'soft'].includes(settings?.prismCornerStyle)
    ? settings.prismCornerStyle
    : 'balanced';
  const prismCodeFont = ['default', 'jetbrains', 'cascadia', 'sfmono'].includes(settings?.prismCodeFont)
    ? settings.prismCodeFont
    : 'default';
  const prismMotion = ['off', 'subtle', 'standard', 'ultra'].includes(settings?.prismMotionLevel)
    ? settings.prismMotionLevel
    : 'ultra';
  const prismLigatures = settings?.prismCodeLigatures === true ? '1' : '0';

  setAttrIfChanged(targetEl, 'data-prism-palette', prismPalette);
  setAttrIfChanged(targetEl, 'data-prism-light-preset', prismLightPreset);
  setAttrIfChanged(targetEl, 'data-prism-accent', prismAccent);
  setAttrIfChanged(targetEl, 'data-prism-corners', prismCorners);
  setAttrIfChanged(targetEl, 'data-prism-code-font', prismCodeFont);
  setAttrIfChanged(targetEl, 'data-prism-ligatures', prismLigatures);
  setAttrIfChanged(targetEl, 'data-ag-cs-motion', prismMotion);
}

const ALLOWED_SIDECAR_THEME_VARS = new Set([
  '--background', '--content', '--shell', '--body-background',
  '--sidebar', '--sidebar-muted', '--sidebar-secondary',
  '--card', '--card-border', '--border', '--secondary', '--secondary-foreground',
  '--muted', '--muted-foreground', '--foreground', '--placeholder',
  '--primary', '--primary-foreground', '--accent', '--link',
  '--error', '--warning', '--success', '--scrim',
  '--ag-cs-tonal-0', '--ag-cs-tonal-1', '--ag-cs-tonal-2', '--ag-cs-tonal-3', '--ag-cs-tonal-4',
  '--font-sans',
]);

/**
 * Listen for Obsidian Prism host `postMessage` theme sync packets inside Sidebar `iframe`
 * (zero white flash when host theme switches) and attach 0fps idle/blur pause attributes.
 *
 * @param {() => object|null|undefined} [getSettingsFn]
 * @returns {() => void}
 */
export function installPrismHostMessageThemeSync(getSettingsFn = null) {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }
  const rootEl = document.documentElement;
  if (!rootEl) return () => {};

  const isTrustedHostOrigin = (origin) => {
    const raw = String(origin || '').trim();
    if (!raw) return true;
    return (
      /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(raw) ||
      /^vscode-file:\/\/vscode-app$/i.test(raw) ||
      /^(?:plugin|vscode-webview):\/\//i.test(raw)
    );
  };

  const onMessage = (event) => {
    const data = event?.data;
    if (!data || typeof data !== 'object') return;
    const isParentSource = Boolean(window.parent && window.parent !== window && event?.source === window.parent);
    if (event?.source != null && !isParentSource && event.source !== window) return;
    if (event?.origin && !isTrustedHostOrigin(event.origin)) {
      if (!(event.origin === 'null' && isParentSource)) return;
    }
    const isPrismThemeMsg =
      data.type === 'ag-prism:theme-vars' ||
      data.type === 'obsidian-prism:theme' ||
      data.type === 'theme-change';
    if (!isPrismThemeMsg) return;
    const payload = data.payload && typeof data.payload === 'object' ? data.payload : null;
    const themeVal = data.theme || payload?.themeType;
    if (themeVal === 'light' || themeVal === 'dark') {
      setAttrIfChanged(rootEl, 'data-color-scheme', themeVal);
    }
    const paletteRaw = data.palette || payload?.palette;
    const paletteVal = paletteRaw === 'claude' ? 'warm' : paletteRaw;
    if (paletteVal === 'obsidian' || paletteVal === 'warm') {
      setAttrIfChanged(rootEl, 'data-prism-palette', paletteVal);
    }
    const lightPresetVal = data.lightPreset || payload?.lightPreset;
    if (lightPresetVal === 'crystal' || lightPresetVal === 'alabaster') {
      setAttrIfChanged(rootEl, 'data-prism-light-preset', lightPresetVal);
    }
    const varsObj =
      (data.vars && typeof data.vars === 'object' ? data.vars : null) ||
      (payload?.cssVariables && typeof payload.cssVariables === 'object' ? payload.cssVariables : null);
    if (varsObj) {
      for (const [k, v] of Object.entries(varsObj)) {
        if (!ALLOWED_SIDECAR_THEME_VARS.has(k)) continue;
        if (typeof v !== 'string' || v.length > 256 || /[;{}]/.test(v)) continue;
        setOrClearStyleVar(rootEl, k, v.trim());
      }
    }
  };

  const isEmbeddedFrame = Boolean(window.parent && window.parent !== window);

  const syncIdlePause = (applySettings = true) => {
    const isHidden = document.visibilityState === 'hidden' || document.hidden === true;
    const isBlurred =
      !isEmbeddedFrame && typeof document.hasFocus === 'function' ? !document.hasFocus() : false;
    if (isHidden || isBlurred) {
      setAttrIfChanged(rootEl, 'data-prism-win-blur', '1');
    } else {
      removeAttrIfPresent(rootEl, 'data-prism-win-blur');
      if (applySettings && typeof getSettingsFn === 'function') {
        applyAppearanceToRoot(rootEl, getSettingsFn(), { includeFontScale: true });
      }
    }
  };

  const onFocusOrVisibility = () => syncIdlePause(true);

  window.addEventListener?.('message', onMessage);
  window.addEventListener?.('blur', onFocusOrVisibility);
  window.addEventListener?.('focus', onFocusOrVisibility);
  document.addEventListener?.('visibilitychange', onFocusOrVisibility);
  syncIdlePause(false);

  return () => {
    window.removeEventListener?.('message', onMessage);
    window.removeEventListener?.('blur', onFocusOrVisibility);
    window.removeEventListener?.('focus', onFocusOrVisibility);
    document.removeEventListener?.('visibilitychange', onFocusOrVisibility);
  };
}

/**
 * Installs a `window` `message` bridge inside the Usage Monitor sidebar webview so the
 * Antigravity host window can request precomputed `/api/prism/home-snapshot` payloads via
 * `postMessage` when `plugin://` / `sidecar-iframe` targets are omitted from CDP `/json/list`.
 *
 * @returns {() => void}
 */
export function installSidecarHomeSnapshotMessageBridge() {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function' ||
    typeof window.sidecar?.fetch !== 'function' ||
    !window.parent ||
    window.parent === window
  ) {
    return () => {};
  }

  const isTrustedParentOrigin = (origin) => {
    const o = String(origin ?? '').trim();
    if (!o || o === 'null') return true;
    return /^(?:vscode-file:\/\/vscode-app|file:\/\/|https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?)$/i.test(
      o
    );
  };

  const onMessage = async (event) => {
    if (!event || event.source !== window.parent) return;
    if (!isTrustedParentOrigin(event.origin)) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.type !== 'ag-usage-monitor:home-snapshot-req') {
      return;
    }
    const requestId = String(msg.requestId || '').trim();
    if (!requestId) return;

    const replyTarget = event.origin && event.origin !== 'null' ? event.origin : '*';
    const postReply = (payload) => {
      try {
        event.source.postMessage(payload, replyTarget);
      } catch {
        try {
          event.source.postMessage(payload, '*');
        } catch {}
      }
    };

    postReply({ type: 'ag-usage-monitor:home-snapshot-ack', requestId });

    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    const range = ['all', '30d', '7d'].includes(String(params.range || ''))
      ? String(params.range)
      : 'all';
    const workspace =
      typeof params.workspace === 'string' && params.workspace ? params.workspace : 'all';
    const includeArchived = params.includeArchived === false ? 'false' : 'true';
    const force = params.force ? '1' : '0';
    const conversationId = String(params.conversationId || '').trim();
    const qsParams = new URLSearchParams({
      range,
      workspace,
      includeArchived,
      force,
    });
    if (conversationId) {
      qsParams.set('conversationId', conversationId);
    }
    const requestPath = `/api/prism/home-snapshot?${qsParams.toString().replace(/\+/g, '%20')}`;
    const safeTimeout = Math.max(1000, Math.min(20000, Number(params.timeoutMs) || 12000));

    let timer = 0;
    try {
      const fetchPromise = window.sidecar.fetch(requestPath, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
      });
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Sidecar home-snapshot timeout')), safeTimeout);
      });
      const res = await Promise.race([fetchPromise, timeoutPromise]);
      let data = null;
      let status = 200;
      let resOk = true;
      if (res && typeof res.json === 'function') {
        status = Number(res.status || 200);
        resOk = res.ok !== false && status >= 200 && status < 300;
        data = await res.json().catch(() => null);
      } else if (res && typeof res === 'object' && 'body' in res) {
        status = Number(res.status || 200);
        resOk = res.ok !== false && status >= 200 && status < 300;
        data = typeof res.body === 'string' ? JSON.parse(res.body) : res.body;
      } else {
        data = res;
      }
      if (!resOk) {
        postReply({
          type: 'ag-usage-monitor:home-snapshot-res',
          requestId,
          ok: false,
          error: data?.error || `HTTP ${status}`,
        });
        return;
      }
      if (data && data.ok === true && data.rollup && typeof data.rollup === 'object') {
        postReply({
          type: 'ag-usage-monitor:home-snapshot-res',
          requestId,
          ok: true,
          data,
        });
        return;
      }
      postReply({
        type: 'ag-usage-monitor:home-snapshot-res',
        requestId,
        ok: false,
        error: data?.error || 'Invalid home snapshot payload',
      });
    } catch (err) {
      postReply({
        type: 'ag-usage-monitor:home-snapshot-res',
        requestId,
        ok: false,
        error: String(err?.message || err || 'Sidecar fetch error'),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  window.addEventListener('message', onMessage);
  try {
    window.parent.postMessage({ type: 'ag-usage-monitor:sidecar-ready' }, '*');
  } catch {}

  return () => {
    window.removeEventListener?.('message', onMessage);
  };
}

function isTrustedSidecarParentOrigin(origin) {
  const o = String(origin ?? '').trim();
  if (!o || o === 'null') return true;
  return /^(?:vscode-file:\/\/vscode-app|file:\/\/|https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?)$/i.test(
    o
  );
}

/**
 * Installs a `window` `message` bridge inside the Usage Monitor sidebar webview so the
 * Antigravity host window can forward live in-page performance telemetry snapshots over the
 * SSH sidecar channel (`window.sidecar.fetch` -> `POST /api/perf-telemetry`).
 *
 * @param {{ getSidebarPerfStats?: () => (object | null) }} [options]
 * @returns {() => void}
 */
export function installSidecarPerfTelemetryMessageBridge({ getSidebarPerfStats } = {}) {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function' ||
    typeof window.sidecar?.fetch !== 'function' ||
    !window.parent ||
    window.parent === window
  ) {
    return () => {};
  }

  let inFlight = false;
  let lastPushAt = 0;

  const onMessage = async (event) => {
    if (!event || event.source !== window.parent) return;
    if (!isTrustedSidecarParentOrigin(event.origin)) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.type !== PERF_TELEMETRY_MSG_TYPES.push) {
      return;
    }
    if (!msg.snapshot || typeof msg.snapshot !== 'object') {
      return;
    }

    const now = Date.now();
    if (inFlight || (!msg.force && lastPushAt > 0 && now - lastPushAt < 5000)) {
      return;
    }

    const replyTarget = event.origin && event.origin !== 'null' ? event.origin : '*';
    const postReply = (payload) => {
      try {
        event.source.postMessage(payload, replyTarget);
      } catch {
        try {
          event.source.postMessage(payload, '*');
        } catch {}
      }
    };

    inFlight = true;
    lastPushAt = now;
    let timer = 0;
    try {
      let sidebarPerf = null;
      if (typeof getSidebarPerfStats === 'function') {
        try {
          sidebarPerf = getSidebarPerfStats() || null;
        } catch {}
      }
      const payload = {
        ...msg.snapshot,
        source: msg.snapshot.source || 'sidecar-iframe-push',
        sidebarPerf,
      };
      const fetchPromise = window.sidecar.fetch('/api/perf-telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Sidecar perf-telemetry timeout')), 6000);
      });
      const res = await Promise.race([fetchPromise, timeoutPromise]);

      let data = null;
      let status = 200;
      let resOk = true;
      if (res && typeof res.json === 'function') {
        status = Number(res.status || 200);
        resOk = res.ok !== false && status >= 200 && status < 300;
        data = await res.json().catch(() => null);
      } else if (res && typeof res === 'object' && 'body' in res) {
        status = Number(res.status || 200);
        resOk = res.ok !== false && status >= 200 && status < 300;
        data = typeof res.body === 'string' ? JSON.parse(res.body) : res.body;
      } else {
        data = res;
        resOk = res?.ok !== false;
      }

      if (!resOk) {
        postReply({
          type: PERF_TELEMETRY_MSG_TYPES.ack,
          ok: false,
          receivedAt: null,
          error: data?.error || `HTTP ${status}`,
        });
        return;
      }

      postReply({
        type: PERF_TELEMETRY_MSG_TYPES.ack,
        ok: true,
        receivedAt: data?.receivedAt || null,
      });
    } catch (err) {
      postReply({
        type: PERF_TELEMETRY_MSG_TYPES.ack,
        ok: false,
        receivedAt: null,
        error: String(err?.message || err || 'Sidecar fetch error'),
      });
    } finally {
      inFlight = false;
      if (timer) clearTimeout(timer);
    }
  };

  window.addEventListener('message', onMessage);
  return () => {
    window.removeEventListener?.('message', onMessage);
  };
}

/**
 * Ask the Antigravity host window to open or focus the dedicated right-sidebar
 * `Usage Efficiency` tab and sync the active compare selection.
 *
 * @param {{ items?: Array<object>, activeId?: string }} [payload]
 * @returns {boolean}
 */
export function postEfficiencyCompareOpenRequest(payload = {}) {
  if (
    typeof window === 'undefined' ||
    !window.parent ||
    window.parent === window ||
    typeof window.parent.postMessage !== 'function'
  ) {
    return false;
  }
  try {
    window.parent.postMessage(
      {
        type: EFFICIENCY_COMPARE_MSG_TYPES.openRequest,
        items: Array.isArray(payload.items) ? payload.items : undefined,
        activeId: String(payload.activeId || '').trim().toLowerCase(),
      },
      '*'
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Installs a bidirectional `window` `message` bridge between the Antigravity host window
 * (`prism/efficiency-compare-bridge.js`) and the right-sidebar sidecar iframe so compare
 * selections work reliably both locally and over SSH (where host `localStorage` and the
 * `plugin://` sidecar origin are isolated).
 *
 * @param {{
 *   view?: 'efficiency' | 'monitor',
 *   onCommand?: (cmd: { action: string, items: Array<object>, activeId: string }) => Array<object> | void,
 *   getItems?: () => Array<object>,
 *   subscribeItems?: (cb: (items: Array<object>) => void) => (() => void),
 * }} [options]
 * @returns {() => void}
 */
export function installSidecarEfficiencyCompareMessageBridge({
  view = 'monitor',
  onCommand = null,
  getItems = null,
  subscribeItems = null,
} = {}) {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function' ||
    !window.parent ||
    window.parent === window
  ) {
    return () => {};
  }

  let applyingFromHost = false;
  let lastSyncedSig = '';
  let lastSyncedCount = 0;

  const serializeSig = (items) => {
    try {
      return JSON.stringify(Array.isArray(items) ? items : []);
    } catch {
      return '';
    }
  };

  if (typeof getItems === 'function') {
    const initial = getItems();
    lastSyncedSig = serializeSig(initial);
    lastSyncedCount = Array.isArray(initial) ? initial.length : 0;
  }

  const onMessage = (event) => {
    if (!event || event.source !== window.parent) return;
    if (!isTrustedSidecarParentOrigin(event.origin)) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.type !== EFFICIENCY_COMPARE_MSG_TYPES.command) {
      return;
    }
    const items = Array.isArray(msg.items) ? msg.items : [];
    const activeId = String(msg.activeId || '').trim().toLowerCase();
    const action = String(msg.action || 'sync');
    applyingFromHost = true;
    try {
      const applied =
        typeof onCommand === 'function' ? onCommand({ action, items, activeId }) : items;
      const effectiveList = Array.isArray(applied) ? applied : items;
      lastSyncedSig = serializeSig(effectiveList);
      lastSyncedCount = effectiveList.length;
    } finally {
      applyingFromHost = false;
    }
    const replyTarget = event.origin && event.origin !== 'null' ? event.origin : '*';
    const ackPayload = {
      type: EFFICIENCY_COMPARE_MSG_TYPES.ack,
      view,
      activeId,
      count: items.length,
    };
    try {
      event.source.postMessage(ackPayload, replyTarget);
    } catch {
      try {
        event.source.postMessage(ackPayload, '*');
      } catch {}
    }
  };

  window.addEventListener('message', onMessage);

  let unsubItems = null;
  if (typeof subscribeItems === 'function') {
    unsubItems = subscribeItems((items) => {
      if (applyingFromHost) return;
      const list = Array.isArray(items) ? items : [];
      const sig = serializeSig(list);
      if (sig === lastSyncedSig) return;
      const becameEmpty = lastSyncedCount > 0 && list.length === 0;
      lastSyncedSig = sig;
      lastSyncedCount = list.length;
      try {
        window.parent.postMessage(
          {
            type: EFFICIENCY_COMPARE_MSG_TYPES.sync,
            view,
            items: list,
            ...(becameEmpty ? { autoClose: true } : {}),
          },
          '*'
        );
      } catch {}
    });
  }

  try {
    window.parent.postMessage(
      {
        type: EFFICIENCY_COMPARE_MSG_TYPES.ready,
        view,
        items: typeof getItems === 'function' ? getItems() : [],
      },
      '*'
    );
  } catch {}

  return () => {
    window.removeEventListener?.('message', onMessage);
    if (typeof unsubItems === 'function') unsubItems();
  };
}
