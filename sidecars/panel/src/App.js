/**
 * @fileoverview Root Application Shell (App.js).
 * Combines the compact dual-layer header (TopSessionHeader + TopLongPillNav)
 * and single-viewport functional views.
 */

import { defineComponent } from './core/component.js';
import { copyPlainTextToClipboard } from './core/stepInspector.js';
import { h, patchAttr, patchClasses, patchText } from './core/domPatch.js';
import { isWindowOverlayMode } from './core/httpClient.js';
import { createSvgIcon } from './icons/SvgIcon.js';
import { i18nStore, t } from './i18n/index.js';
import { normalizePromptCacheOverlayAlert } from '../shared/settings-normalization.mjs';
import {
  evaluatePromptCacheStatus,
  formatPromptCacheContextSummary,
  formatPromptCacheCountdown,
} from '../shared/telemetry-display-rules.mjs';
import {
  fetchTelemetry,
  getDefaultCtxInspectorAgentId,
  normalizeClientWindowMountMode,
  resolveScopedConversation,
  telemetryStore,
} from './store/telemetryStore.js';
import { dismissUiToast, getViewTabs, showUiToast, uiStore } from './store/uiStore.js';
import { BridgeStatusNotice } from './components/settings/BridgeStatusNotice.js';
import { TopSessionHeader } from './components/layout/TopSessionHeader.js';
import { TopLongPillNav } from './components/ui/TopLongPillNav.js';
import { LiveOverviewView } from './views/LiveOverviewView.js';
import { ConsumptionView } from './views/ConsumptionView.js';
import { StepsDetailView } from './views/StepsDetailView.js';
import { SettingsView } from './views/SettingsView.js';
import { ConversationEfficiencyView } from './views/ConversationEfficiencyView.js';

const APP_VIEW_SHORTCUT_MAP = Object.freeze({
  1: 'overview',
  2: 'consumption',
  3: 'steps',
  4: 'settings',
});

function isEditableKeyTarget(e) {
  const path = typeof e?.composedPath === 'function' ? e.composedPath() : null;
  const target = (Array.isArray(path) && path[0]) || e?.target;
  if (!target || typeof target !== 'object') return false;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  if (typeof target.getAttribute === 'function') {
    const ce = target.getAttribute('contenteditable');
    if (ce === '' || ce === 'true') return true;
  }
  return false;
}

export const App = defineComponent({
  name: 'App',
  setup({ onCleanup }) {
    const sessionHeader = TopSessionHeader();
    const topPillNav = TopLongPillNav({
      modelValue: uiStore.getState().activeView,
      items: getViewTabs(),
      onUpdateModelValue: (nextView) => {
        uiStore.setState({ activeView: nextView });
      },
    });

    const mountedViews = Object.create(null);
    const viewFactories = {
      overview: () => LiveOverviewView(),
      consumption: () => ConsumptionView(),
      steps: () => StepsDetailView(),
      settings: () => SettingsView(),
      efficiency: () =>
        ConversationEfficiencyView({
          showBackButton: true,
          deferInitialFetch: uiStore.getState().activeView !== 'efficiency',
          onBack: () => uiStore.setState({ activeView: 'consumption' }),
        }),
    };

    const globalBridgeNotice = BridgeStatusNotice({
      dismissible: true,
    });
    const bannerSlotEl = h('div', { className: 'app-bridge-banner-slot', hidden: true }, [
      globalBridgeNotice.el,
    ]);

    function syncGlobalBridgeBanner() {
      const activeView = uiStore.getState().activeView;
      const telemetry = telemetryStore.getState().telemetry;
      const settings = telemetry?.settings;
      const mountMode = settings
        ? normalizeClientWindowMountMode(settings.windowMountMode, settings.enableWindowOverlay)
        : 'sidebar';
      const hasCtxOverrides = Boolean(
        settings?.modelContextWindows && Object.keys(settings.modelContextWindows).length > 0
      );
      const shouldOfferGlobal =
        !isWindowOverlayMode() &&
        activeView !== 'settings' &&
        (mountMode !== 'sidebar' || hasCtxOverrides);
      globalBridgeNotice.refs.update({
        visible: shouldOfferGlobal,
        contextMode: mountMode === 'sidebar' && hasCtxOverrides,
        windowBridge: telemetry?.windowBridge || null,
        hostPlatform: telemetry?.hostPlatform || 'win32',
      });
      patchAttr(bannerSlotEl, 'hidden', globalBridgeNotice.el.hasAttribute('hidden'));
    }

    const initialActiveView = uiStore.getState().activeView || 'overview';
    const viewMap = {
      overview: h('div', { className: 'view-pane view-pane-host', 'data-view-pane': 'overview', hidden: initialActiveView !== 'overview' }),
      consumption: h('div', { className: 'view-pane view-pane-host', 'data-view-pane': 'consumption', hidden: initialActiveView !== 'consumption' }),
      steps: h('div', { className: 'view-pane view-pane-host', 'data-view-pane': 'steps', hidden: initialActiveView !== 'steps' }),
      settings: h('div', { className: 'view-pane view-pane-host', 'data-view-pane': 'settings', hidden: initialActiveView !== 'settings' }),
      efficiency: h('div', { className: 'view-pane view-pane-host', 'data-view-pane': 'efficiency', hidden: initialActiveView !== 'efficiency' }),
    };

    function ensureViewMounted(viewKey) {
      if (mountedViews[viewKey]) return mountedViews[viewKey];
      const factory = viewFactories[viewKey];
      const hostEl = viewMap[viewKey];
      if (!factory || !hostEl) return null;
      const view = factory();
      if (view?.el?.classList) {
        view.el.classList.remove('view-pane');
        view.el.classList.add('view-pane-inner');
      }
      hostEl.appendChild(view.el);
      mountedViews[viewKey] = view;
      return view;
    }

    const stageEl = h('div', { className: 'viewport-stage' }, [
      viewMap.overview,
      viewMap.consumption,
      viewMap.steps,
      viewMap.settings,
      viewMap.efficiency,
    ]);

    const toastMsgEl = h('span', { className: 'app-toast-msg' });
    const toastDetailEl = h('span', { className: 'app-toast-detail text-mono', hidden: true });
    let activeToastAction = null;
    let activeToastId = 0;
    let toastAutoTimer = null;
    let toastRemainingMs = 0;
    let toastStartedAt = 0;

    function clearToastTimer() {
      if (toastAutoTimer) {
        clearTimeout(toastAutoTimer);
        toastAutoTimer = null;
      }
    }

    function scheduleToastAutoClose(toastId, delayMs) {
      clearToastTimer();
      if (!(delayMs > 0)) return;
      toastRemainingMs = delayMs;
      toastStartedAt = Date.now();
      toastAutoTimer = setTimeout(() => {
        toastAutoTimer = null;
        dismissUiToast(toastId);
      }, delayMs);
    }

    const toastActionLabelEl = h('span');
    const toastActionBtn = h(
      'button',
      {
        type: 'button',
        className: 'app-toast-action',
        hidden: true,
        onclick: () => {
          const fn = activeToastAction;
          if (typeof fn === 'function') fn();
        },
      },
      [createSvgIcon('folder', { size: 12 }), toastActionLabelEl]
    );
    const toastCloseBtn = h(
      'button',
      {
        type: 'button',
        className: 'app-toast-close',
        'aria-label': t('export.closeToast'),
        title: t('export.closeToast'),
        onclick: () => dismissUiToast(activeToastId),
      },
      [createSvgIcon('close', { size: 11 })]
    );
    const toastEl = h(
      'div',
      {
        className: 'app-toast',
        role: 'status',
        'aria-live': 'polite',
        hidden: true,
        onMouseenter: () => {
          if (toastAutoTimer) {
            const elapsed = Date.now() - toastStartedAt;
            toastRemainingMs = Math.max(800, toastRemainingMs - elapsed);
            clearToastTimer();
          }
        },
        onMouseleave: () => {
          if (activeToastId && toastRemainingMs > 0 && !toastAutoTimer) {
            scheduleToastAutoClose(activeToastId, toastRemainingMs);
          }
        },
      },
      [
        h('div', { className: 'app-toast-body' }, [toastMsgEl, toastDetailEl]),
        toastActionBtn,
        toastCloseBtn,
      ]
    );

    function syncToastState(toast) {
      if (!toast || !toast.message) {
        clearToastTimer();
        activeToastId = 0;
        activeToastAction = null;
        toastRemainingMs = 0;
        patchAttr(toastEl, 'hidden', true);
        return;
      }
      activeToastId = toast.id;
      activeToastAction = toast.onAction;
      patchText(toastMsgEl, toast.message);
      const hasDetail = Boolean(toast.detail);
      patchAttr(toastDetailEl, 'hidden', !hasDetail);
      if (hasDetail) {
        patchText(toastDetailEl, toast.detail);
        patchAttr(toastDetailEl, 'title', toast.detail);
      }
      const hasAction = Boolean(toast.actionLabel && typeof toast.onAction === 'function');
      patchAttr(toastActionBtn, 'hidden', !hasAction);
      if (hasAction) {
        patchText(toastActionLabelEl, toast.actionLabel);
      }
      patchClasses(toastEl, {
        'tone-ok': toast.tone === 'ok',
        'tone-info': toast.tone === 'info',
        'tone-warn': toast.tone === 'warn',
      });
      patchAttr(toastEl, 'hidden', false);
      scheduleToastAutoClose(toast.id, toast.durationMs);
    }

    const shellEl = h(
      'main',
      {
        className: 'app-shell',
        tabIndex: -1,
        onKeydown: (e) => {
          if (!e || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
          if (isEditableKeyTarget(e)) return;
          const key = String(e.key || '');
          const mappedView = APP_VIEW_SHORTCUT_MAP[key];
          if (mappedView) {
            e.preventDefault();
            if (uiStore.getState().activeView !== mappedView) {
              uiStore.setState({ activeView: mappedView });
            }
            return;
          }
          if (key === 'r' || key === 'R') {
            e.preventDefault();
            void fetchTelemetry({ force: true });
            return;
          }
          if (key === '/') {
            e.preventDefault();
            sessionHeader.refs?.convSelect?.openAndFocusSearch?.();
          }
        },
      },
      [
        h('div', { className: 'top-deck' }, [sessionHeader.el, topPillNav.el]),
        bannerSlotEl,
        stageEl,
        toastEl,
      ]
    );

    function syncStepsBadge() {
      const uiSt = uiStore.getState();
      const scopeForBadge = uiSt.activeView === 'steps' ? uiSt.selectedAgentScope : 'all';
      const { scopedConv } = resolveScopedConversation(
        telemetryStore.getState().telemetry,
        scopeForBadge,
        uiSt.ctxInspectorAgentId
      );
      const stepCount = scopedConv?.stepCount ?? 0;
      topPillNav.setProps({
        items: getViewTabs().map((tabItem) =>
          tabItem.value === 'steps'
            ? { ...tabItem, badge: stepCount > 0 ? stepCount : '' }
            : tabItem
        ),
      });
    }

    const unsubUi = uiStore.subscribe(
      (st) => st.activeView,
      (activeView) => {
        topPillNav.setValue(activeView === 'efficiency' ? 'consumption' : activeView);
        const mounted = ensureViewMounted(activeView);
        for (const [key, paneEl] of Object.entries(viewMap)) {
          patchAttr(paneEl, 'hidden', key !== activeView);
        }
        if (activeView === 'overview') {
          mounted?.refs?.viewScrollbar?.refresh();
        } else if (activeView === 'consumption') {
          mounted?.refs?.viewScrollbar?.refresh();
        } else if (activeView === 'steps') {
          mounted?.refs?.refreshStepTableViewport?.();
          mounted?.refs?.stepsScroll?.refresh();
          mounted?.refs?.modelsScroll?.refresh();
        } else if (activeView === 'settings') {
          mounted?.refs?.viewScrollbar?.refresh();
        } else if (activeView === 'efficiency') {
          mounted?.refs?.viewScrollbar?.refresh();
          mounted?.refresh?.(false);
        }
        syncStepsBadge();
        syncGlobalBridgeBanner();
      }
    );

    let syncedSettingsCtxMode = null;

    function syncContextAgentModeFromSettings(settings) {
      if (!settings || typeof settings !== 'object') return;
      const nextMode = getDefaultCtxInspectorAgentId(settings);
      if (nextMode === syncedSettingsCtxMode) return;
      const prevSynced = syncedSettingsCtxMode;
      syncedSettingsCtxMode = nextMode;
      const curCtx = uiStore.getState().ctxInspectorAgentId;
      if (prevSynced !== null || curCtx === 'main' || curCtx === 'auto') {
        if (curCtx !== nextMode) {
          uiStore.setState({ ctxInspectorAgentId: nextMode });
        }
      }
    }

    syncContextAgentModeFromSettings(telemetryStore.getState().telemetry?.settings);

    // Standalone / Sidebar mode: reuse global AppToast for main-session cache expiry alerts (at most once per idle cycle)
    let standaloneCacheTickTimer = null;
    const notifiedStandaloneCacheCycles = new Set();

    function stopStandaloneCacheTicker() {
      if (standaloneCacheTickTimer) {
        clearInterval(standaloneCacheTickTimer);
        standaloneCacheTickTimer = null;
      }
    }

    function checkStandalonePromptCacheAlert() {
      if (isWindowOverlayMode()) {
        stopStandaloneCacheTicker();
        return;
      }
      const telemetry = telemetryStore.getState().telemetry;
      const settings = telemetry?.settings;
      const promptCache = telemetry?.activeConversation?.promptCache || null;
      const ev = evaluatePromptCacheStatus(promptCache, settings);
      const overlayAlertEnabled = normalizePromptCacheOverlayAlert(settings?.promptCacheOverlayAlert);
      if (!ev.enabled || !overlayAlertEnabled || !ev.cycleKey) {
        stopStandaloneCacheTicker();
        return;
      }
      if (ev.shouldAlert && !notifiedStandaloneCacheCycles.has(ev.cycleKey)) {
        notifiedStandaloneCacheCycles.add(ev.cycleKey);
        while (notifiedStandaloneCacheCycles.size > 32) {
          const oldest = notifiedStandaloneCacheCycles.values().next().value;
          if (!oldest) break;
          notifiedStandaloneCacheCycles.delete(oldest);
        }
        showUiToast({
          message: t('promptCache.alertExpiringTitle', {
            time: formatPromptCacheCountdown(ev.remainingSec),
          }),
          detail: t('promptCache.alertMeta', {
            model: ev.modelLabel || ev.modelFamily || t('fmt.unknownModel'),
            ctx: formatPromptCacheContextSummary(ev.contextPct, ev.contextTokens),
          }),
          actionLabel: t('promptCache.copyCompactBtn'),
          onAction: () => {
            void copyPlainTextToClipboard('/compact').then((ok) => {
              if (ok) {
                showUiToast({
                  message: t('promptCache.copiedCompactToast'),
                  tone: 'ok',
                  durationMs: 2200,
                });
              }
            });
          },
          tone: 'warn',
          durationMs: 12000,
        });
      }
      const shouldTick =
        (ev.state === 'warm' || ev.state === 'expiring') &&
        !notifiedStandaloneCacheCycles.has(ev.cycleKey);
      if (shouldTick && !standaloneCacheTickTimer) {
        standaloneCacheTickTimer = setInterval(() => {
          checkStandalonePromptCacheAlert();
        }, 1000);
      } else if (!shouldTick) {
        stopStandaloneCacheTicker();
      }
    }

    const unsubStepCount = telemetryStore.subscribe(
      (st) => ({
        stepCount: st.telemetry?.activeConversation?.stepCount ?? 0,
        totalStepsAllAgents: st.telemetry?.activeConversation?.totalStepsAllAgents ?? 0,
        subagentCount: st.telemetry?.activeConversation?.subagentCount ?? 0,
        promptCache: st.telemetry?.activeConversation?.promptCache ?? null,
        promptCacheAlertEnabled: st.telemetry?.settings?.promptCacheAlertEnabled,
        promptCacheOverlayAlert: st.telemetry?.settings?.promptCacheOverlayAlert,
        promptCacheMinContextPct: st.telemetry?.settings?.promptCacheMinContextPct,
        promptCacheWarnBeforeSec: st.telemetry?.settings?.promptCacheWarnBeforeSec,
        promptCacheFamilyTtlSec: st.telemetry?.settings?.promptCacheFamilyTtlSec,
        promptCacheModelTtlSec: st.telemetry?.settings?.promptCacheModelTtlSec,
        windowMountMode: st.telemetry?.settings?.windowMountMode,
        enableWindowOverlay: st.telemetry?.settings?.enableWindowOverlay,
        contextAgentMode: st.telemetry?.settings?.contextAgentMode,
        modelContextWindows: st.telemetry?.settings?.modelContextWindows,
        windowBridge: st.telemetry?.windowBridge,
        hostPlatform: st.telemetry?.hostPlatform,
      }),
      () => {
        syncContextAgentModeFromSettings(telemetryStore.getState().telemetry?.settings);
        syncStepsBadge();
        syncGlobalBridgeBanner();
        checkStandalonePromptCacheAlert();
      }
    );
    checkStandalonePromptCacheAlert();

    const unsubScopeBadge = uiStore.subscribe(
      (st) => st.selectedAgentScope,
      () => syncStepsBadge()
    );

    const unsubToast = uiStore.subscribe(
      (st) => st.toast,
      (toast) => syncToastState(toast)
    );
    syncToastState(uiStore.getState().toast);

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => {
        syncStepsBadge();
        globalBridgeNotice.refs.refreshLabels();
        patchAttr(bannerSlotEl, 'hidden', globalBridgeNotice.el.hasAttribute('hidden'));
        patchAttr(toastCloseBtn, 'aria-label', t('export.closeToast'));
        patchAttr(toastCloseBtn, 'title', t('export.closeToast'));
      }
    );

    onCleanup(() => {
      stopStandaloneCacheTicker();
      clearToastTimer();
      unsubUi();
      unsubStepCount();
      unsubScopeBadge();
      unsubToast();
      unsubI18n();
      globalBridgeNotice.destroy();
      sessionHeader.destroy();
      topPillNav.destroy();
      for (const view of Object.values(mountedViews)) {
        view?.destroy?.();
      }
    });

    return {
      el: shellEl,
      refs: {
        sessionHeader,
        topPillNav,
        globalBridgeNotice,
        toastEl,
        toastActionBtn,
        get overviewView() {
          return mountedViews.overview || null;
        },
        get consumptionView() {
          return mountedViews.consumption || null;
        },
        get stepsView() {
          return mountedViews.steps || null;
        },
        get settingsView() {
          return mountedViews.settings || null;
        },
        get convEfficiencyView() {
          return mountedViews.efficiency || null;
        },
      },
    };
  },
});
