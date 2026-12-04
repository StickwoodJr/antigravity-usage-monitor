/**
 * @fileoverview Async entry point for Antigravity Usage & Speed Monitor.
 * Automatically branches between Auxiliary Sidebar Webview mode (`#app-root`)
 * and Main Window Dual-Mount Overlay mode (`window.__AGUsageMonitorBridge`).
 */

import { App } from './App.js';
import { ConversationEfficiencyView } from './views/ConversationEfficiencyView.js';
import { mountWindowOverlay } from './components/layout/WindowOverlayShell.js';
import { h } from './core/domPatch.js';
import {
  applyAppearanceToRoot,
  installPrismHostMessageThemeSync,
  installSidecarEfficiencyCompareMessageBridge,
  installSidecarHomeSnapshotMessageBridge,
  installSidecarPerfTelemetryMessageBridge,
} from './core/appearance.js';
import { isWindowOverlayMode } from './core/httpClient.js';
import { setI18nLanguage } from './i18n/index.js';
import {
  fetchConversationEfficiency,
  fetchTelemetry,
  startAsyncTelemetryLoop,
  telemetryStore,
} from './store/telemetryStore.js';
import { setEfficiencyCompareItems, uiStore } from './store/uiStore.js';

function isEfficiencySidebarRoute() {
  try {
    if (typeof window === 'undefined' || !window.location) return false;
    const pathname = String(window.location.pathname || '').replace(/\/+$/, '') || '/';
    if (/(?:^|\/)efficiency$/i.test(pathname)) return true;
    const params = new URLSearchParams(window.location.search || '');
    return params.get('view') === 'efficiency';
  } catch {
    return false;
  }
}

function attachSharedThemeSync() {
  const syncDocAppearance = (settings) => {
    setI18nLanguage(settings?.language);
    if (typeof document !== 'undefined' && document.documentElement) {
      applyAppearanceToRoot(document.documentElement, settings, { includeFontScale: true });
    }
  };
  syncDocAppearance(telemetryStore.getState().telemetry?.settings);

  const unsubAppearance = telemetryStore.subscribe(
    (st) => st.telemetry?.settings,
    syncDocAppearance
  );

  let hostThemeObserver = null;
  let colorSchemeMql = null;
  const onHostThemeChange = () => {
    syncDocAppearance(telemetryStore.getState().telemetry?.settings);
  };
  try {
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      hostThemeObserver = new MutationObserver(onHostThemeChange);
      if (document.documentElement) {
        hostThemeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['class', 'style', 'data-theme', 'data-vscode-theme-kind'],
        });
      }
      if (document.body) {
        hostThemeObserver.observe(document.body, {
          attributes: true,
          attributeFilter: ['class', 'style', 'data-theme', 'data-vscode-theme-kind'],
        });
      }
      if (document.head) {
        hostThemeObserver.observe(document.head, {
          childList: true,
          characterData: true,
          subtree: true,
        });
      }
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      colorSchemeMql = window.matchMedia('(prefers-color-scheme: dark)');
      colorSchemeMql?.addEventListener?.('change', onHostThemeChange);
    }
  } catch {
    // ignore observer setup errors in constrained environments
  }

  const stopThemeMessageSync = installPrismHostMessageThemeSync(
    () => telemetryStore.getState().telemetry?.settings
  );

  return () => {
    hostThemeObserver?.disconnect?.();
    colorSchemeMql?.removeEventListener?.('change', onHostThemeChange);
    stopThemeMessageSync();
    unsubAppearance();
  };
}

async function bootstrapEfficiencySidebarApp(mountTarget = document.getElementById('app-root')) {
  if (!mountTarget) return null;
  if (typeof document !== 'undefined') {
    document.title = 'Usage Efficiency';
  }
  const convEfficiencyView = ConversationEfficiencyView({
    showBackButton: false,
    deferInitialFetch: false,
  });
  const shellEl = h('main', { className: 'app-shell eff-standalone-shell', tabIndex: -1 }, [
    convEfficiencyView.el,
  ]);
  mountTarget.appendChild(shellEl);

  const stopThemeSync = attachSharedThemeSync();
  const stopEfficiencyBridge = installSidecarEfficiencyCompareMessageBridge({
    view: 'efficiency',
    getItems: () => uiStore.getState().efficiencyCompareItems || [],
    subscribeItems: (cb) =>
      uiStore.subscribe((st) => st.efficiencyCompareItems, (items) => cb(items), {
        immediate: false,
      }),
    onCommand: ({ items }) => {
      const prevItems = uiStore.getState().efficiencyCompareItems || [];
      const applied = setEfficiencyCompareItems(items, { persist: true });
      if (
        prevItems.length === 0 &&
        applied.length > 0 &&
        applied.every((it) => it.kind === 'project')
      ) {
        uiStore.setState({ efficiencyAlign: 'timeline' });
      }
      void fetchConversationEfficiency({ items: applied, force: false });
      return applied;
    },
  });

  void fetchTelemetry({ force: false });
  const onSidebarVisible = () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    void fetchTelemetry({ force: false });
    convEfficiencyView.refresh?.(false);
  };
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onSidebarVisible);
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', onSidebarVisible);
  }

  return {
    appInstance: convEfficiencyView,
    stopPolling: () => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onSidebarVisible);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', onSidebarVisible);
      }
      stopEfficiencyBridge();
      stopThemeSync();
      convEfficiencyView.destroy?.();
    },
  };
}

async function bootstrapApp(mountTarget = document.getElementById('app-root')) {
  if (!mountTarget) return null;
  if (isEfficiencySidebarRoute()) {
    return bootstrapEfficiencySidebarApp(mountTarget);
  }
  const appInstance = App();
  mountTarget.appendChild(appInstance.el);

  const stopThemeSync = attachSharedThemeSync();
  const stopSidecarHomeBridge = installSidecarHomeSnapshotMessageBridge();
  const stopEfficiencyBridge = installSidecarEfficiencyCompareMessageBridge({
    view: 'monitor',
    getItems: () => uiStore.getState().efficiencyCompareItems || [],
    subscribeItems: (cb) =>
      uiStore.subscribe((st) => st.efficiencyCompareItems, (items) => cb(items), {
        immediate: false,
      }),
    onCommand: ({ items }) => setEfficiencyCompareItems(items, { persist: true }),
  });
  const stopSidecarPerfBridge = installSidecarPerfTelemetryMessageBridge({
    getSidebarPerfStats: () => ({
      domNodes: typeof document !== 'undefined' ? document.getElementsByTagName('*').length : 0,
      hidden: Boolean(typeof document !== 'undefined' && document.hidden),
      hasTelemetry: Boolean(telemetryStore.getState().telemetry),
    }),
  });
  const stopPolling = startAsyncTelemetryLoop(2000);
  const onSidebarVisible = () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    void fetchTelemetry({ force: false });
  };
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onSidebarVisible);
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', onSidebarVisible);
  }
  return {
    appInstance,
    stopPolling: () => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onSidebarVisible);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', onSidebarVisible);
      }
      stopThemeSync();
      stopSidecarHomeBridge();
      stopEfficiencyBridge();
      stopSidecarPerfBridge();
      stopPolling();
    },
  };
}

function startEntry() {
  if (isWindowOverlayMode()) {
    mountWindowOverlay();
    return;
  }
  if (
    typeof window !== 'undefined' &&
    !window.sidecar?.fetch &&
    typeof document !== 'undefined' &&
    document.documentElement
  ) {
    document.documentElement.setAttribute('data-standalone', 'true');
  }
  bootstrapApp();
}

function init() {
  if (typeof document === 'undefined') return;
  if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', () => {
      startEntry();
    });
  } else {
    startEntry();
  }
}

init();
