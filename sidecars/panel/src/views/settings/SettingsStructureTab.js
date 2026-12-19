/**
 * @fileoverview Preferences Tab 2: `SettingsStructureTab.js` ("结构").
 * Organizes the 4 structure settings panes under a dedicated 3rd-level menu bar,
 * renders live previews powered by the decoupled real UI components (`CapsuleBarWidget`,
 * `createDynamicWidgetHost` in `hover` / `overview` modes, and `StepTableWidget`)
 * with simulated telemetry, and supports smooth mouse drag-and-drop reordering.
 */

import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchStyleVar, patchText } from '../../core/domPatch.js';
import { formatMetric, formatTokens, formatUsd } from '../../core/formatters.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import {
  getCapsuleMetricOptions,
  getOverviewMetricOptions,
  hasArgonWeeklyQuotaPool,
  resolveSpecificQuotaSlotSummary,
} from '../../registries/metricRegistry.js';
import { getStepColumnOptions } from '../../registries/stepColumnRegistry.js';
import {
  createDynamicWidgetHost,
  getOverviewModuleOptions,
} from '../../registries/widgetRegistry.js';
import {
  DEFAULT_QUOTA_PACE_MARKER,
  DEFAULT_QUOTA_RESET_TIME_FORMAT,
  normalizeQuotaPaceMarker,
  normalizeQuotaResetTimeFormat,
} from '../../../shared/settings-normalization.mjs';
import {
  DEFAULT_CLIENT_CONTEXT_AGENT_MODE,
  DEFAULT_CLIENT_HOVER_MODULES,
  DEFAULT_CLIENT_OVERVIEW_METRICS,
  DEFAULT_CLIENT_OVERVIEW_MODULES,
  DEFAULT_CLIENT_POPOVER_WIDTH,
  DEFAULT_CLIENT_STEP_COLUMNS,
  DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT,
  DEFAULT_CLIENT_TOPBAR_SLOTS,
  MAX_CLIENT_POPOVER_WIDTH,
  MIN_CLIENT_POPOVER_WIDTH,
  normalizeClientCliStatusLineSlots,
  normalizeClientContextAgentMode,
  normalizeClientHoverModules,
  normalizeClientOverviewMetrics,
  normalizeClientOverviewModules,
  normalizeClientPopoverWidth,
  normalizeClientPopoverWidthMode,
  normalizeClientStepColumns,
  normalizeClientStepTokenComboFormat,
  normalizeClientTopbarSlots,
  normalizeClientWindowMountMode,
  resolveEffectiveClientCliStatusLineSlots,
  resolveOverlayCtxInspectorAgentId,
  resolveScopedConversation,
  saveSettingsPatch,
  triggerCliStatusLineAction,
} from '../../store/telemetryStore.js';
import { getVisibleMonitorView, uiStore } from '../../store/uiStore.js';
import { BridgeStatusNotice } from '../../components/settings/BridgeStatusNotice.js';
import { CollapsibleSection } from '../../components/settings/CollapsibleSection.js';
import { EditableSlotList } from '../../components/settings/EditableSlotList.js';
import { buildStructurePreviewTelemetry } from '../../components/settings/structurePreviewMock.js';
import { CustomNumberInput } from '../../components/ui/CustomNumberInput.js';
import { CustomSelect } from '../../components/ui/CustomSelect.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch.js';
import {
  CapsuleBarWidget,
  buildCapsuleSlotContext,
} from '../../components/widgets/CapsuleBarWidget.js';
import { StepTableWidget } from '../../components/widgets/StepTableWidget.js';

const STRUCTURE_THIRD_TABS = Object.freeze([
  { key: 'mount', icon: 'dock', labelKey: 'settings.str.tabMount' },
  { key: 'hover', icon: 'layers', labelKey: 'settings.str.tabHover' },
  { key: 'overview', icon: 'pulse', labelKey: 'settings.str.tabOverview' },
  { key: 'steps', icon: 'table', labelKey: 'settings.str.tabSteps' },
]);

function normalizeStructureTabKey(raw) {
  const k = String(raw || '').trim();
  return k === 'hover' || k === 'overview' || k === 'steps' ? k : 'mount';
}

function getMountModeOptions() {
  return [
    { value: 'dual', label: t('settings.str.mountDual') },
    { value: 'composer', label: t('settings.str.mountComposer') },
    { value: 'sidebar', label: t('settings.str.mountSidebar') },
  ];
}

function getPopoverWidthModeOptions() {
  return [
    { value: 'auto', label: t('settings.str.popoverWidthAuto') },
    { value: 'custom', label: t('settings.str.popoverWidthCustom') },
  ];
}

function getContextAgentModeOptions() {
  return [
    { value: 'main', label: t('settings.str.contextAgentMain') },
    { value: 'auto', label: t('settings.str.contextAgentAuto') },
  ];
}

function getQuotaResetTimeFormatOptions() {
  return [
    { value: 'relative', label: t('settings.str.quotaResetTimeRelative') },
    { value: 'exact', label: t('settings.str.quotaResetTimeExact') },
  ];
}

function getQuotaPaceMarkerOptions() {
  return [
    { value: 'off', label: t('settings.str.quotaPaceOff') },
    { value: 'overpace', label: t('settings.str.quotaPaceOverpace') },
    { value: 'weekly', label: t('settings.str.quotaPaceWeekly') },
    { value: 'all', label: t('settings.str.quotaPaceAll') },
  ];
}

function isSameList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function formatCliPreviewSlot(slotKey, slotCtx, isEn) {
  const safeCtx = slotCtx || {};
  const quotas = safeCtx.quotas || {};
  const quotaPct = (key, fallback) => {
    const summary = resolveSpecificQuotaSlotSummary(quotas, key);
    return summary && Number.isFinite(summary.roundedPct) ? summary.roundedPct : fallback;
  };
  switch (slotKey) {
    case 'tps': {
      const val = Number.isFinite(Number(safeCtx.tps)) ? Number(safeCtx.tps).toFixed(1) : '68.4';
      return { prefix: '', text: `${val} t/s`, tone: 'good', pillPct: null };
    }
    case 'stream_tps': {
      const val = Number.isFinite(Number(safeCtx.streamTps))
        ? Number(safeCtx.streamTps).toFixed(1)
        : '124.0';
      return { prefix: '', text: t('fmt.cliStream', { val }), tone: 'good', pillPct: null };
    }
    case 'avg_tps': {
      const val = Number.isFinite(Number(safeCtx.avgTps)) ? Number(safeCtx.avgTps).toFixed(1) : '59.6';
      return {
        prefix: '',
        text: `avg ${val}`,
        tone: 'info',
        pillPct: null,
      };
    }
    case 'ttft': {
      const val = Number.isFinite(Number(safeCtx.ttft)) ? formatMetric(Number(safeCtx.ttft), 's') : '1.1s';
      return { prefix: '', text: val, tone: 'good', pillPct: null };
    }
    case 'cost': {
      const num = Number.isFinite(Number(safeCtx.stepCost)) ? Number(safeCtx.stepCost) : 0.042;
      return { prefix: '', text: `$${num.toFixed(3)}`, tone: 'normal', pillPct: null };
    }
    case 'session_cost': {
      const num = Number.isFinite(Number(safeCtx.sessionCost)) ? Number(safeCtx.sessionCost) : 1.28;
      return { prefix: '', text: formatUsd(num), tone: 'normal', pillPct: null };
    }
    case 'cache_hit': {
      const pct = Number.isFinite(Number(safeCtx.cacheHitPct))
        ? Math.round(Number(safeCtx.cacheHitPct))
        : 95;
      return {
        prefix: '',
        text: `cache ${pct}%`,
        tone: 'good',
        pillPct: null,
      };
    }
    case 'cache_ttl': {
      return {
        prefix: t('fmt.capsuleCacheTtlPrefix'),
        text: '3m40s',
        tone: 'good',
        pillPct: null,
      };
    }
    case 'session_tokens': {
      const tokStr = Number.isFinite(Number(safeCtx.sessionTokens))
        ? formatTokens(Number(safeCtx.sessionTokens))
        : '1.8M';
      return { prefix: '', text: `${tokStr} tok`, tone: 'muted', pillPct: null };
    }
    case 'quota_auto': {
      const pct = quotaPct('quota_auto', 64);
      return {
        prefix: '5h ',
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'gemini_5h': {
      const pct = quotaPct('gemini_5h', 64);
      return {
        prefix: 'G5h ',
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'gemini_weekly': {
      const pct = quotaPct('gemini_weekly', 52);
      return {
        prefix: 'Gw ',
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'argon_weekly': {
      const pct = quotaPct('argon_weekly', 42);
      return {
        prefix: 'Aw ',
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'claude_5h': {
      const pct = quotaPct('claude_5h', 32);
      return {
        prefix: 'C5h ',
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'claude_weekly': {
      const pct = quotaPct('claude_weekly', 59);
      return {
        prefix: 'Cw ',
        text: `${pct}%`,
        tone: 'good',
        pillPct: pct,
      };
    }
    case 'context':
    default: {
      const pct = Number.isFinite(Number(safeCtx.usedPct))
        ? Math.round(Number(safeCtx.usedPct))
        : 56;
      return {
        prefix: 'Ctx ',
        text: `${pct}%`,
        tone: 'accent',
        pillPct: pct,
      };
    }
  }
}

export const SettingsStructureTab = defineComponent({
  name: 'SettingsStructureTab',
  setup({ props, onCleanup }) {
    let activeThirdTab = normalizeStructureTabKey(uiStore.getState().settingsStructureTab);
    let draftWindowMountMode = 'dual';
    let draftPopoverWidthMode = 'auto';
    let draftPopoverWidth = DEFAULT_CLIENT_POPOVER_WIDTH;
    let draftEnableCliStatusLine = false;
    let draftCliStatusLineSlots = null;
    let draftShowTopbarMulti = true;
    let draftEnableChatTurnSummary = true;
    let draftAutoCloseLocalOnSsh = false;
    let draftContextAgentMode = DEFAULT_CLIENT_CONTEXT_AGENT_MODE;
    let draftTopbarSlots = [...DEFAULT_CLIENT_TOPBAR_SLOTS];
    let draftHoverModules = [...DEFAULT_CLIENT_HOVER_MODULES];
    let draftOverviewModules = [...DEFAULT_CLIENT_OVERVIEW_MODULES];
    let draftOverviewMetrics = [...DEFAULT_CLIENT_OVERVIEW_METRICS];
    let draftQuotaResetTimeFormat = DEFAULT_QUOTA_RESET_TIME_FORMAT;
    let draftQuotaPaceMarker = DEFAULT_QUOTA_PACE_MARKER;
    let draftShowStepTurnRail = false;
    let draftShowStepAgentBadge = true;
    let draftShowStepSpeedColor = false;
    let draftShowStepFilterToolbar = false;
    let draftShowStepSafetyReview = false;
    let draftStepTokenComboFormat = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT;
    let rawStepTokenComboText = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT;
    let draftStepColumns = [...DEFAULT_CLIENT_STEP_COLUMNS];
    let latestSettings = null;
    let latestWindowBridge = null;
    let latestCliStatusLine = null;
    let latestHostPlatform = 'win32';
    let latestQuotas = null;

    function getEffectiveDraftCliSlots() {
      return resolveEffectiveClientCliStatusLineSlots({
        cliStatusLineSlots: draftCliStatusLineSlots,
        topbarCapsuleSlots: draftTopbarSlots,
      });
    }

    function isStructureVisible() {
      const st = uiStore.getState();
      return getVisibleMonitorView(st) === 'settings' && st.settingsSubTab === 'structure';
    }

    function buildDraftTelemetry() {
      const effectiveCliSlots = getEffectiveDraftCliSlots();
      const includeArgonPool =
        hasArgonWeeklyQuotaPool(latestQuotas) ||
        draftTopbarSlots.includes('argon_weekly') ||
        effectiveCliSlots.includes('argon_weekly');
      return buildStructurePreviewTelemetry(
        latestSettings,
        {
          windowMountMode: draftWindowMountMode,
          enableWindowOverlay: draftWindowMountMode !== 'sidebar',
          popoverWidthMode: draftPopoverWidthMode,
          popoverWidth: draftPopoverWidth,
          enableCliStatusLine: draftEnableCliStatusLine,
          showTopbarMultiSession: draftShowTopbarMulti,
          enableChatTurnSummary: draftEnableChatTurnSummary,
          contextAgentMode: draftContextAgentMode,
          topbarCapsuleSlots: draftTopbarSlots,
          hoverModules: draftHoverModules,
          overviewModules: draftOverviewModules,
          overviewMetrics: draftOverviewMetrics,
          quotaResetTimeFormat: draftQuotaResetTimeFormat,
          quotaPaceMarker: draftQuotaPaceMarker,
          showStepTurnRail: draftShowStepTurnRail,
          showStepAgentBadge: draftShowStepAgentBadge,
          showStepSpeedColor: draftShowStepSpeedColor,
          showStepFilterToolbar: draftShowStepFilterToolbar,
          showStepSafetyReview: draftShowStepSafetyReview,
          stepTokenComboFormat: draftStepTokenComboFormat,
          stepTableColumns: draftStepColumns,
        },
        { includeArgonPool }
      );
    }

    async function persistStructurePatch(sectionComp, patchObj, successKey = 'settings.saved') {
      sectionComp.refs.showStatus(t('settings.saving'), 0);
      try {
        await saveSettingsPatch(patchObj);
        sectionComp.refs.showStatus(t(successKey), 1500);
      } catch {
        if (latestSettings) {
          renderSettings(latestSettings);
        }
        sectionComp.refs.showStatus(t('settings.saveFailed'), 2500);
      }
    }

    // --- 3rd-Level Navigation Bar ---
    const thirdNavBtnMap = new Map();
    const thirdNavBtns = STRUCTURE_THIRD_TABS.map((item) => {
      const labelEl = h('span', {
        className: 'structure-thirdnav-label',
        text: t(item.labelKey),
      });
      const btn = h(
        'button',
        {
          type: 'button',
          className: `structure-thirdnav-btn${item.key === activeThirdTab ? ' is-active' : ''}`,
          role: 'tab',
          'aria-selected': item.key === activeThirdTab ? 'true' : 'false',
          'data-structure-tab': item.key,
          onClick: () => {
            applyActiveThirdTab(item.key);
            if (uiStore.getState().settingsStructureTab !== item.key) {
              uiStore.setState({ settingsStructureTab: item.key });
            }
          },
          onKeydown: (e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              const curIdx = Math.max(
                0,
                STRUCTURE_THIRD_TABS.findIndex((it) => it.key === item.key)
              );
              const delta = e.key === 'ArrowRight' ? 1 : -1;
              const nextIdx =
                (curIdx + delta + STRUCTURE_THIRD_TABS.length) % STRUCTURE_THIRD_TABS.length;
              const nextItem = STRUCTURE_THIRD_TABS[nextIdx];
              if (nextItem) {
                applyActiveThirdTab(nextItem.key);
                if (uiStore.getState().settingsStructureTab !== nextItem.key) {
                  uiStore.setState({ settingsStructureTab: nextItem.key });
                }
                thirdNavBtnMap.get(nextItem.key)?.btn?.focus?.();
              }
            }
          },
        },
        [createSvgIcon(item.icon, { size: 12 }), labelEl]
      );
      thirdNavBtnMap.set(item.key, { btn, labelEl, labelKey: item.labelKey });
      return btn;
    });

    const thirdNavGlider = h('div', { className: 'thirdnav-glider', 'aria-hidden': 'true' });
    const thirdNavBar = h(
      'div',
      {
        className: 'settings-thirdnav-bar',
        role: 'tablist',
        'aria-label': t('settings.str.thirdTabAria'),
      },
      [thirdNavGlider, ...thirdNavBtns]
    );
    patchStyleVar(
      thirdNavBar,
      '--active-third-index',
      Math.max(
        0,
        STRUCTURE_THIRD_TABS.findIndex((it) => it.key === activeThirdTab)
      )
    );

    // --- Pane 1: 挂载与胶囊栏 (`mount`) ---
    const capsulePreviewWidget = CapsuleBarWidget({});
    const mountPreviewCanvas = h('div', { className: 'structure-preview-canvas' }, [
      capsulePreviewWidget.el,
    ]);

    const mountModeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.mountMode'),
    });
    const popoverWidthLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.popoverWidthLabel'),
    });
    const multiToggleLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.multiToggle'),
    });
    const chatTurnSummaryLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.chatTurnSummaryToggle'),
    });
    const autoCloseLocalOnSshLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.autoCloseLocalOnSshToggle'),
    });
    const contextAgentModeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.contextAgentModeLabel'),
    });
    const cliCapsuleLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.cliCapsuleToggle'),
    });
    const cliSlotsLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.cliSlotsLabel'),
    });
    const cliStatusHintEl = h('span', {
      className: 'settings-hint-text cli-status-hint',
    });
    let cliActionBusy = false;
    let activeCliStatusAction = '';
    const cliStatusActionBtn = h('button', {
      type: 'button',
      className: 'cli-status-action-btn',
      hidden: true,
      text: t('settings.str.cliRestoreBtn'),
      onClick: async () => {
        if (cliActionBusy || !activeCliStatusAction) return;
        cliActionBusy = true;
        const actionToRun = activeCliStatusAction;
        patchAttr(cliStatusActionBtn, 'disabled', true);
        patchText(cliStatusActionBtn, t('settings.str.cliRestoringBtn'));
        mountSection.refs.showStatus(t('settings.saving'), 0);
        try {
          const res = await triggerCliStatusLineAction(actionToRun);
          if (res?.cliStatusLine) {
            latestCliStatusLine = res.cliStatusLine;
          }
          if (res?.settings && typeof res.settings === 'object') {
            latestSettings = { ...(latestSettings || {}), ...res.settings };
            draftEnableCliStatusLine = latestSettings.enableCliStatusLine === true;
          }
          mountSection.refs.showStatus(
            res?.ok === false ? t('settings.saveFailed') : t('settings.saved'),
            1800
          );
        } catch {
          mountSection.refs.showStatus(t('settings.saveFailed'), 2500);
        } finally {
          cliActionBusy = false;
          patchAttr(cliStatusActionBtn, 'disabled', false);
          syncMountSectionMeta();
          props.onLayoutChange?.();
        }
      },
    });
    const capsuleSlotsLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.capsuleSlotsLabel'),
    });

    const windowMountSelect = CustomSelect({
      modelValue: draftWindowMountMode,
      icon: 'dock',
      options: getMountModeOptions(),
      onUpdateModelValue: (val) => {
        const nextMode = normalizeClientWindowMountMode(val);
        draftWindowMountMode = nextMode;
        syncMountSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(mountSection, {
          windowMountMode: nextMode,
          enableWindowOverlay: nextMode !== 'sidebar',
        });
      },
    });

    const popoverWidthStepper = CustomNumberInput({
      modelValue: draftPopoverWidth,
      min: MIN_CLIENT_POPOVER_WIDTH,
      max: MAX_CLIENT_POPOVER_WIDTH,
      step: 10,
      ariaLabel: t('settings.str.popoverWidthLabel'),
      onUpdateModelValue: (val) => {
        const nextWidth = normalizeClientPopoverWidth(val);
        draftPopoverWidth = nextWidth;
        syncMountSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(mountSection, {
          popoverWidthMode: draftPopoverWidthMode,
          popoverWidth: draftPopoverWidth,
        });
      },
    });

    const popoverWidthNumWrap = h(
      'span',
      { className: 'settings-number-wrap', hidden: draftPopoverWidthMode !== 'custom' },
      [popoverWidthStepper.el, h('span', { className: 'settings-number-unit', text: 'px' })]
    );

    const popoverWidthModeToggle = SegmentedControl({
      ariaLabel: t('settings.str.popoverWidthLabel'),
      modelValue: draftPopoverWidthMode,
      options: getPopoverWidthModeOptions(),
      onUpdateModelValue: (val) => {
        draftPopoverWidthMode = normalizeClientPopoverWidthMode(val);
        syncMountSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(mountSection, {
          popoverWidthMode: draftPopoverWidthMode,
          popoverWidth: draftPopoverWidth,
        });
      },
    });

    const multiSessionToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.multiToggle',
      preset: 'visibility',
      modelValue: 'show',
      onUpdateModelValue: (val) => {
        draftShowTopbarMulti = val !== 'hide';
        syncMountSectionMeta();
        void persistStructurePatch(mountSection, {
          showTopbarMultiSession: draftShowTopbarMulti,
        });
      },
    });

    const chatTurnSummaryToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.chatTurnSummaryToggle',
      preset: 'enable',
      modelValue: 'on',
      onUpdateModelValue: (val) => {
        draftEnableChatTurnSummary = val !== 'off';
        syncMountSectionMeta();
        void persistStructurePatch(mountSection, {
          enableChatTurnSummary: draftEnableChatTurnSummary,
        });
      },
    });

    const autoCloseLocalOnSshToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.autoCloseLocalOnSshToggle',
      preset: 'enable',
      modelValue: 'off',
      onUpdateModelValue: (val) => {
        draftAutoCloseLocalOnSsh = val !== 'off';
        syncMountSectionMeta();
        void persistStructurePatch(mountSection, {
          autoCloseLocalWindowOnSsh: draftAutoCloseLocalOnSsh,
        });
      },
    });

    const contextAgentModeToggle = SegmentedControl({
      ariaLabel: t('settings.str.contextAgentModeLabel'),
      modelValue: draftContextAgentMode,
      options: getContextAgentModeOptions(),
      onUpdateModelValue: (val) => {
        const nextMode = normalizeClientContextAgentMode(val);
        draftContextAgentMode = nextMode;
        uiStore.setState({ ctxInspectorAgentId: nextMode });
        syncMountSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(mountSection, {
          contextAgentMode: nextMode,
        });
      },
    });

    const cliCapsuleToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.cliCapsuleToggle',
      preset: 'enable',
      modelValue: 'off',
      onUpdateModelValue: (val) => {
        draftEnableCliStatusLine = val !== 'off';
        syncMountSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(mountSection, {
          enableCliStatusLine: draftEnableCliStatusLine,
        });
      },
    });

    const cliPreviewMultiTextEl = h('span', {
      text: t('settings.str.cliPreviewRunning', { count: 1 }),
    });
    const cliPreviewMultiEl = h('span', { className: 'cli-preview-multi' }, [
      h('span', { className: 'cli-preview-dot', 'aria-hidden': 'true', text: '●' }),
      cliPreviewMultiTextEl,
    ]);
    const cliPreviewSlotParts = [];
    const cliPreviewSepEls = [];
    const cliPreviewChildren = [cliPreviewMultiEl];
    for (let i = 0; i < 6; i += 1) {
      if (i > 0) {
        const sepEl = h('span', {
          className: 'cli-preview-sep',
          'aria-hidden': 'true',
          text: '|',
        });
        cliPreviewSepEls.push(sepEl);
        cliPreviewChildren.push(sepEl);
      }
      const prefixEl = h('span', { className: 'cli-preview-prefix' });
      const valueEl = h('span', { className: 'cli-preview-val' });
      const slotEl = h('span', { className: 'cli-preview-slot' }, [
        prefixEl,
        valueEl,
      ]);
      cliPreviewSlotParts.push({ slotEl, prefixEl, valueEl });
      cliPreviewChildren.push(slotEl);
    }
    const cliPreviewEl = h('div', { className: 'cli-status-preview' }, cliPreviewChildren);

    const cliSlotsList = EditableSlotList({
      items: getEffectiveDraftCliSlots(),
      options: getCapsuleMetricOptions(),
      minItems: 1,
      maxItems: 6,
      addBtnTextFn: (count, max) => t('settings.str.addCliSlot', { count, max }),
      onPreview: (previewItems) => {
        draftCliStatusLineSlots = normalizeClientCliStatusLineSlots(previewItems);
        refreshCliPreview();
      },
      onChange: (nextItems) => {
        draftCliStatusLineSlots = normalizeClientCliStatusLineSlots(nextItems);
        syncMountSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(mountSection, {
          cliStatusLineSlots: draftCliStatusLineSlots,
        });
      },
    });

    const cliStatusFooterEl = h('div', { className: 'cli-status-footer', hidden: true }, [
      cliStatusHintEl,
      cliStatusActionBtn,
    ]);

    const cliStatusDetailEl = h('div', { className: 'cli-statusline-detail' }, [
      cliPreviewEl,
      h('div', { className: 'form-row' }, [cliSlotsLabelEl, cliSlotsList.el]),
      cliStatusFooterEl,
    ]);

    const cliStatusGroupEl = h('div', { className: 'cli-statusline-group', hidden: true }, [
      h('div', { className: 'settings-divider' }),
      h('div', { className: 'settings-inline-row' }, [cliCapsuleLabelEl, cliCapsuleToggle.el]),
      cliStatusDetailEl,
    ]);

    const topbarSlotsList = EditableSlotList({
      items: draftTopbarSlots,
      options: getCapsuleMetricOptions(),
      minItems: 1,
      maxItems: 5,
      addBtnTextFn: (count, max) => t('settings.str.addCapsuleSlot', { count, max }),
      onPreview: (previewItems) => {
        draftTopbarSlots = normalizeClientTopbarSlots(previewItems);
        refreshMountPreview();
      },
      onChange: (nextItems) => {
        draftTopbarSlots = normalizeClientTopbarSlots(nextItems);
        syncMountSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(mountSection, {
          topbarCapsuleSlots: draftTopbarSlots,
        });
      },
    });

    const mountBridgeNotice = BridgeStatusNotice({});

    const mountSection = CollapsibleSection({
      collapsible: false,
      icon: 'dock',
      title: t('settings.str.mountSection'),
      badgeText: t('settings.str.mountBadge', { count: draftTopbarSlots.length }),
      onReset: () => {
        draftWindowMountMode = 'dual';
        draftPopoverWidthMode = 'auto';
        draftPopoverWidth = DEFAULT_CLIENT_POPOVER_WIDTH;
        popoverWidthStepper.setProps({ modelValue: DEFAULT_CLIENT_POPOVER_WIDTH });
        draftEnableCliStatusLine = false;
        draftCliStatusLineSlots = null;
        draftShowTopbarMulti = true;
        draftEnableChatTurnSummary = true;
        draftAutoCloseLocalOnSsh = false;
        draftContextAgentMode = DEFAULT_CLIENT_CONTEXT_AGENT_MODE;
        draftTopbarSlots = [...DEFAULT_CLIENT_TOPBAR_SLOTS];
        uiStore.setState({ ctxInspectorAgentId: DEFAULT_CLIENT_CONTEXT_AGENT_MODE });
        syncMountSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(
          mountSection,
          {
            windowMountMode: 'dual',
            enableWindowOverlay: true,
            popoverWidthMode: 'auto',
            popoverWidth: DEFAULT_CLIENT_POPOVER_WIDTH,
            enableCliStatusLine: false,
            cliStatusLineSlots: null,
            showTopbarMultiSession: true,
            enableChatTurnSummary: true,
            autoCloseLocalWindowOnSsh: false,
            contextAgentMode: DEFAULT_CLIENT_CONTEXT_AGENT_MODE,
            topbarCapsuleSlots: [...DEFAULT_CLIENT_TOPBAR_SLOTS],
          },
          'settings.resetDone'
        );
      },
      children: [
        mountPreviewCanvas,
        h('div', { className: 'settings-divider' }),
        h('div', { className: 'form-row' }, [mountModeLabelEl, windowMountSelect.el]),
        mountBridgeNotice.el,
        h('div', { className: 'settings-inline-row' }, [
          popoverWidthLabelEl,
          h('div', { className: 'settings-inline-controls' }, [
            popoverWidthModeToggle.el,
            popoverWidthNumWrap,
          ]),
        ]),
        h('div', { className: 'settings-inline-row' }, [
          multiToggleLabelEl,
          multiSessionToggle.el,
        ]),
        h('div', { className: 'settings-inline-row' }, [
          chatTurnSummaryLabelEl,
          chatTurnSummaryToggle.el,
        ]),
        h('div', { className: 'settings-inline-row' }, [
          autoCloseLocalOnSshLabelEl,
          autoCloseLocalOnSshToggle.el,
        ]),
        h('div', { className: 'settings-inline-row' }, [
          contextAgentModeLabelEl,
          contextAgentModeToggle.el,
        ]),
        h('div', { className: 'form-row' }, [capsuleSlotsLabelEl, topbarSlotsList.el]),
        cliStatusGroupEl,
      ],
    });

    function refreshCliPreview(previewData = null) {
      const effectiveSlots = getEffectiveDraftCliSlots();
      const isEn = getEffectiveLocale() === 'en-US';
      const mockData = previewData || buildDraftTelemetry();
      const { scopedConv, ctxAgent, aggregated } = resolveScopedConversation(
        mockData,
        'all',
        resolveOverlayCtxInspectorAgentId(mockData, 'auto')
      );
      const slotCtx = buildCapsuleSlotContext(mockData, { scopedConv, ctxAgent, aggregated });
      const runningCount = Math.max(
        1,
        Array.isArray(mockData?.runningConversations) ? mockData.runningConversations.length : 1
      );
      patchAttr(cliPreviewMultiEl, 'hidden', !draftShowTopbarMulti);
      patchText(cliPreviewMultiTextEl, t('settings.str.cliPreviewRunning', { count: runningCount }));
      for (let i = 0; i < cliPreviewSlotParts.length; i += 1) {
        const parts = cliPreviewSlotParts[i];
        const sepEl = i > 0 ? cliPreviewSepEls[i - 1] : null;
        const key = effectiveSlots[i];
        const visible = Boolean(key);
        patchAttr(parts.slotEl, 'hidden', !visible);
        if (sepEl) patchAttr(sepEl, 'hidden', !visible);
        if (visible) {
          const item = formatCliPreviewSlot(key, slotCtx, isEn);
          const isPill = Number.isFinite(item.pillPct);
          patchAttr(parts.slotEl, 'data-metric', key);
          patchText(parts.prefixEl, item.prefix || '');
          patchText(parts.valueEl, item.text || '');
          patchStyleVar(parts.slotEl, '--cli-pill-pct', isPill ? `${item.pillPct}%` : '');
          patchClasses(parts.slotEl, {
            'is-pill': isPill,
            'tone-good': item.tone === 'good',
            'tone-info': item.tone === 'info',
            'tone-accent': item.tone === 'accent',
            'tone-muted': item.tone === 'muted',
          });
        }
      }
    }

    function refreshMountPreview() {
      if (!isStructureVisible() || activeThirdTab !== 'mount') return;
      const mockData = buildDraftTelemetry();
      capsulePreviewWidget.refs.update({ data: mockData });
      refreshCliPreview(mockData);
    }

    function syncMountSectionMeta() {
      windowMountSelect.setProps({
        modelValue: draftWindowMountMode,
        options: getMountModeOptions(),
      });
      mountBridgeNotice.refs.update({
        visible: draftWindowMountMode !== 'sidebar',
        windowBridge: latestWindowBridge,
        hostPlatform: latestHostPlatform,
      });
      popoverWidthModeToggle.setProps({
        modelValue: draftPopoverWidthMode,
        options: getPopoverWidthModeOptions(),
      });
      patchAttr(popoverWidthNumWrap, 'hidden', draftPopoverWidthMode !== 'custom');
      if (document?.activeElement !== popoverWidthStepper.refs.textField) {
        popoverWidthStepper.setProps({
          modelValue: draftPopoverWidth,
          ariaLabel: t('settings.str.popoverWidthLabel'),
        });
      }
      multiSessionToggle.setProps({
        modelValue: draftShowTopbarMulti ? 'show' : 'hide',
      });
      chatTurnSummaryToggle.setProps({
        modelValue: draftEnableChatTurnSummary ? 'on' : 'off',
      });
      autoCloseLocalOnSshToggle.setProps({
        modelValue: draftAutoCloseLocalOnSsh ? 'on' : 'off',
      });
      contextAgentModeToggle.setProps({
        modelValue: draftContextAgentMode,
        options: getContextAgentModeOptions(),
        ariaLabel: t('settings.str.contextAgentModeLabel'),
      });
      const cliInstalled = Boolean(latestCliStatusLine?.installed);
      patchAttr(cliStatusGroupEl, 'hidden', !cliInstalled);
      cliCapsuleToggle.setProps({
        modelValue: draftEnableCliStatusLine ? 'on' : 'off',
      });
      patchAttr(cliStatusDetailEl, 'hidden', !draftEnableCliStatusLine);
      const effectiveCliSlots = getEffectiveDraftCliSlots();
      cliSlotsList.refs.setProps({
        items: effectiveCliSlots,
        options: getCapsuleMetricOptions({
          quotas: latestQuotas,
          selectedSlots: effectiveCliSlots,
        }),
        addBtnTextFn: (count, max) => t('settings.str.addCliSlot', { count, max }),
      });
      const preservedCustom = Boolean(latestCliStatusLine?.preservedCustom);
      const isConfigured = Boolean(latestCliStatusLine?.configured);
      const hasInlineSlotFlags = /(?:^|\s)--(?:slots|preset)(?:=|\s|$)/i.test(
        String(latestCliStatusLine?.managedFlags || '')
      );
      const isPausedInCli = cliInstalled && !preservedCustom && !isConfigured && draftEnableCliStatusLine;
      const cliHintText = preservedCustom
        ? t('settings.str.cliCustomCmdHint')
        : isPausedInCli
          ? t('settings.str.cliPausedHint')
          : hasInlineSlotFlags
            ? t('settings.str.cliFlagsOverrideHint')
            : '';
      patchAttr(cliStatusFooterEl, 'hidden', !cliHintText);
      patchClasses(cliStatusHintEl, { 'is-warn': preservedCustom || isPausedInCli });
      patchText(cliStatusHintEl, cliHintText);
      activeCliStatusAction = preservedCustom || isPausedInCli
        ? 'force_install'
        : hasInlineSlotFlags
          ? 'clear_flags'
          : '';
      patchAttr(cliStatusActionBtn, 'hidden', !activeCliStatusAction);
      patchClasses(cliStatusActionBtn, { 'is-warn': preservedCustom });
      if (!cliActionBusy && activeCliStatusAction) {
        patchText(
          cliStatusActionBtn,
          preservedCustom
            ? t('settings.str.cliRestoreBtn')
            : isPausedInCli
              ? t('settings.str.cliEnableBtn')
              : t('settings.str.cliClearFlagsBtn')
        );
      }
      refreshCliPreview();
      topbarSlotsList.refs.setProps({
        items: draftTopbarSlots,
        options: getCapsuleMetricOptions({
          quotas: latestQuotas,
          selectedSlots: draftTopbarSlots,
          settings: latestSettings,
          includeCacheTtl: true,
        }),
        addBtnTextFn: (count, max) => t('settings.str.addCapsuleSlot', { count, max }),
      });
      mountSection.refs.setBadge(
        t('settings.str.mountBadge', { count: draftTopbarSlots.length })
      );
      const isDefault =
        draftWindowMountMode === 'dual' &&
        draftPopoverWidthMode === 'auto' &&
        draftPopoverWidth === DEFAULT_CLIENT_POPOVER_WIDTH &&
        draftEnableCliStatusLine === false &&
        draftCliStatusLineSlots === null &&
        draftShowTopbarMulti === true &&
        draftContextAgentMode === DEFAULT_CLIENT_CONTEXT_AGENT_MODE &&
        isSameList(draftTopbarSlots, DEFAULT_CLIENT_TOPBAR_SLOTS);
      mountSection.refs.setResetDisabled(isDefault);
      refreshMountPreview();
    }

    // --- Pane 2: 鼠标悬浮窗 (`hover`) ---
    const hoverWidgetsContainerEl = h('div', { className: 'wm-hover-widgets' });
    const hoverPreviewTipEl = h('div', { className: 'wm-hover-tip is-preview' }, [
      hoverWidgetsContainerEl,
    ]);
    const hoverPreviewEmptyEl = h('div', {
      className: 'structure-preview-empty',
      hidden: true,
      text: t('settings.str.hoverEmptyHint'),
    });
    const hoverPreviewHost = createDynamicWidgetHost({
      containerEl: hoverWidgetsContainerEl,
      mode: 'hover',
      preview: true,
      isVisibleFn: () => isStructureVisible() && activeThirdTab === 'hover',
      initialModuleKeys: [],
      getCtxAgentId: () =>
        resolveOverlayCtxInspectorAgentId(
          { settings: { contextAgentMode: draftContextAgentMode } },
          'auto'
        ),
    });
    const hoverPreviewCanvas = h('div', { className: 'structure-preview-canvas' }, [
      hoverPreviewTipEl,
      hoverPreviewEmptyEl,
    ]);

    const hoverModulesLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.hoverModulesLabel'),
    });

    const hoverModulesList = EditableSlotList({
      items: draftHoverModules,
      options: getOverviewModuleOptions(),
      minItems: 0,
      maxItems: 4,
      emptyHintText: t('settings.str.hoverEmptyHint'),
      addBtnTextFn: (count, max) => t('settings.str.addHoverModule', { count, max }),
      onPreview: (previewItems) => {
        draftHoverModules = normalizeClientHoverModules(previewItems);
        refreshHoverPreview();
      },
      onChange: (nextItems) => {
        draftHoverModules = normalizeClientHoverModules(nextItems);
        syncHoverSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(hoverSection, {
          hoverModules: draftHoverModules,
        });
      },
    });

    const hoverSection = CollapsibleSection({
      collapsible: false,
      icon: 'layers',
      title: t('settings.str.hoverSection'),
      badgeText: t('settings.str.hoverBadgeCount', { count: draftHoverModules.length }),
      onReset: () => {
        draftHoverModules = [...DEFAULT_CLIENT_HOVER_MODULES];
        syncHoverSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(
          hoverSection,
          { hoverModules: [...DEFAULT_CLIENT_HOVER_MODULES] },
          'settings.resetDone'
        );
      },
      children: [
        hoverPreviewCanvas,
        h('div', { className: 'settings-divider' }),
        h('div', { className: 'form-row' }, [hoverModulesLabelEl, hoverModulesList.el]),
      ],
    });

    function refreshHoverPreview() {
      if (!isStructureVisible() || activeThirdTab !== 'hover') return;
      const hasModules = draftHoverModules.length > 0;
      patchAttr(hoverPreviewTipEl, 'hidden', !hasModules);
      patchAttr(hoverPreviewEmptyEl, 'hidden', hasModules);
      patchText(hoverPreviewEmptyEl, t('settings.str.hoverEmptyHint'));
      hoverPreviewHost.update({
        moduleKeys: draftHoverModules,
        data: buildDraftTelemetry(),
      });
    }

    function syncHoverSectionMeta() {
      hoverModulesList.refs.setProps({
        items: draftHoverModules,
        options: getOverviewModuleOptions(),
        emptyHintText: t('settings.str.hoverEmptyHint'),
        addBtnTextFn: (count, max) => t('settings.str.addHoverModule', { count, max }),
      });
      hoverSection.refs.setBadge(
        draftHoverModules.length === 0
          ? t('settings.str.hoverBadgeOff')
          : t('settings.str.hoverBadgeCount', { count: draftHoverModules.length })
      );
      hoverSection.refs.setResetDisabled(
        isSameList(draftHoverModules, DEFAULT_CLIENT_HOVER_MODULES)
      );
      refreshHoverPreview();
    }

    // --- Pane 3: 实时监控布局 (`overview`) ---
    const overviewPreviewContainerEl = h('div', { className: 'overview-modules-host is-preview' });
    const overviewPreviewHost = createDynamicWidgetHost({
      containerEl: overviewPreviewContainerEl,
      mode: 'overview',
      preview: true,
      isVisibleFn: () => isStructureVisible() && activeThirdTab === 'overview',
      initialModuleKeys: [],
    });
    const overviewPreviewCanvas = h('div', { className: 'structure-preview-canvas' }, [
      overviewPreviewContainerEl,
    ]);

    const overviewModulesLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.overviewModulesLabel'),
    });
    const overviewMetricsLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.overviewMetricsLabel'),
    });
    const overviewMetricsHintEl = h('span', {
      className: 'settings-hint-text',
      hidden: true,
      text: t('settings.str.overviewMetricsInactiveHint'),
    });
    const quotaResetTimeFormatLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.quotaResetTimeFormatLabel'),
    });
    const quotaPaceMarkerLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.quotaPaceMarkerLabel'),
    });

    const quotaResetTimeFormatToggle = SegmentedControl({
      ariaLabel: t('settings.str.quotaResetTimeFormatLabel'),
      modelValue: draftQuotaResetTimeFormat,
      options: getQuotaResetTimeFormatOptions(),
      onUpdateModelValue: (val) => {
        const nextFmt = normalizeQuotaResetTimeFormat(val);
        if (nextFmt === draftQuotaResetTimeFormat) return;
        draftQuotaResetTimeFormat = nextFmt;
        syncOverviewSectionMeta();
        refreshHoverPreview();
        props.onLayoutChange?.();
        void persistStructurePatch(overviewSection, {
          quotaResetTimeFormat: draftQuotaResetTimeFormat,
        });
      },
    });

    const quotaPaceMarkerToggle = SegmentedControl({
      ariaLabel: t('settings.str.quotaPaceMarkerLabel'),
      modelValue: draftQuotaPaceMarker,
      options: getQuotaPaceMarkerOptions(),
      onUpdateModelValue: (val) => {
        const nextPace = normalizeQuotaPaceMarker(val);
        if (nextPace === draftQuotaPaceMarker) return;
        draftQuotaPaceMarker = nextPace;
        syncOverviewSectionMeta();
        refreshHoverPreview();
        props.onLayoutChange?.();
        void persistStructurePatch(overviewSection, {
          quotaPaceMarker: draftQuotaPaceMarker,
        });
      },
    });

    const overviewModulesList = EditableSlotList({
      items: draftOverviewModules,
      options: getOverviewModuleOptions(),
      minItems: 1,
      maxItems: 4,
      addBtnTextFn: (count, max) => t('settings.str.addOverviewModule', { count, max }),
      onPreview: (previewItems) => {
        draftOverviewModules = normalizeClientOverviewModules(previewItems);
        patchAttr(overviewMetricsHintEl, 'hidden', draftOverviewModules.includes('metrics'));
        refreshOverviewPreview();
      },
      onChange: (nextItems) => {
        draftOverviewModules = normalizeClientOverviewModules(nextItems);
        syncOverviewSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(overviewSection, {
          overviewModules: draftOverviewModules,
        });
      },
    });

    const overviewMetricsList = EditableSlotList({
      items: draftOverviewMetrics,
      options: getOverviewMetricOptions(),
      minItems: 1,
      maxItems: 4,
      addBtnTextFn: (count, max) => t('settings.str.addOverviewMetric', { count, max }),
      onPreview: (previewItems) => {
        draftOverviewMetrics = normalizeClientOverviewMetrics(previewItems);
        refreshOverviewPreview();
      },
      onChange: (nextItems) => {
        draftOverviewMetrics = normalizeClientOverviewMetrics(nextItems);
        syncOverviewSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(overviewSection, {
          overviewMetrics: draftOverviewMetrics,
        });
      },
    });

    const overviewSection = CollapsibleSection({
      collapsible: false,
      icon: 'pulse',
      title: t('settings.str.overviewSection'),
      badgeText: t('settings.str.overviewBadge', {
        modCount: draftOverviewModules.length,
        metCount: draftOverviewMetrics.length,
      }),
      onReset: () => {
        draftOverviewModules = [...DEFAULT_CLIENT_OVERVIEW_MODULES];
        draftOverviewMetrics = [...DEFAULT_CLIENT_OVERVIEW_METRICS];
        draftQuotaResetTimeFormat = DEFAULT_QUOTA_RESET_TIME_FORMAT;
        draftQuotaPaceMarker = DEFAULT_QUOTA_PACE_MARKER;
        syncOverviewSectionMeta();
        refreshHoverPreview();
        props.onLayoutChange?.();
        void persistStructurePatch(
          overviewSection,
          {
            overviewModules: [...DEFAULT_CLIENT_OVERVIEW_MODULES],
            overviewMetrics: [...DEFAULT_CLIENT_OVERVIEW_METRICS],
            quotaResetTimeFormat: DEFAULT_QUOTA_RESET_TIME_FORMAT,
            quotaPaceMarker: DEFAULT_QUOTA_PACE_MARKER,
          },
          'settings.resetDone'
        );
      },
      children: [
        overviewPreviewCanvas,
        h('div', { className: 'settings-divider' }),
        h('div', { className: 'form-row' }, [overviewModulesLabelEl, overviewModulesList.el]),
        h('div', { className: 'settings-divider' }),
        h('div', { className: 'settings-inline-row' }, [
          quotaResetTimeFormatLabelEl,
          quotaResetTimeFormatToggle.el,
        ]),
        h('div', { className: 'settings-inline-row' }, [
          quotaPaceMarkerLabelEl,
          quotaPaceMarkerToggle.el,
        ]),
        h('div', { className: 'settings-divider' }),
        h('div', { className: 'form-row' }, [
          overviewMetricsLabelEl,
          overviewMetricsHintEl,
          overviewMetricsList.el,
        ]),
      ],
    });

    function refreshOverviewPreview() {
      if (!isStructureVisible() || activeThirdTab !== 'overview') return;
      overviewPreviewHost.update({
        moduleKeys: draftOverviewModules,
        data: buildDraftTelemetry(),
      });
    }

    function syncOverviewSectionMeta() {
      overviewModulesList.refs.setProps({
        items: draftOverviewModules,
        options: getOverviewModuleOptions(),
        addBtnTextFn: (count, max) => t('settings.str.addOverviewModule', { count, max }),
      });
      overviewMetricsList.refs.setProps({
        items: draftOverviewMetrics,
        options: getOverviewMetricOptions(),
        addBtnTextFn: (count, max) => t('settings.str.addOverviewMetric', { count, max }),
      });
      quotaResetTimeFormatToggle.setProps({
        modelValue: draftQuotaResetTimeFormat,
        options: getQuotaResetTimeFormatOptions(),
        ariaLabel: t('settings.str.quotaResetTimeFormatLabel'),
      });
      quotaPaceMarkerToggle.setProps({
        modelValue: draftQuotaPaceMarker,
        options: getQuotaPaceMarkerOptions(),
        ariaLabel: t('settings.str.quotaPaceMarkerLabel'),
      });
      const metricsModuleActive = draftOverviewModules.includes('metrics');
      patchAttr(overviewMetricsHintEl, 'hidden', metricsModuleActive);
      overviewSection.refs.setBadge(
        t('settings.str.overviewBadge', {
          modCount: draftOverviewModules.length,
          metCount: draftOverviewMetrics.length,
        })
      );
      const isDefault =
        isSameList(draftOverviewModules, DEFAULT_CLIENT_OVERVIEW_MODULES) &&
        isSameList(draftOverviewMetrics, DEFAULT_CLIENT_OVERVIEW_METRICS) &&
        draftQuotaResetTimeFormat === DEFAULT_QUOTA_RESET_TIME_FORMAT &&
        draftQuotaPaceMarker === DEFAULT_QUOTA_PACE_MARKER;
      overviewSection.refs.setResetDisabled(isDefault);
      refreshOverviewPreview();
    }

    // --- Pane 4: 调用明细字段 (`steps`) ---
    const stepTablePreview = StepTableWidget({
      standalone: true,
      interactiveBadges: false,
    });
    const stepsPreviewCanvas = h('div', { className: 'structure-preview-canvas' }, [
      stepTablePreview.el,
    ]);

    const stepTurnRailLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.stepTurnRailToggle'),
    });
    const stepAgentBadgeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.stepAgentBadgeToggle'),
    });
    const stepSpeedColorLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.stepSpeedColorToggle'),
    });
    const stepFilterToolbarLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.stepFilterToolbarToggle'),
    });
    const stepSafetyReviewLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.stepSafetyReviewToggle'),
    });
    const stepSafetyReviewHintEl = h('span', {
      className: 'settings-hint-text',
      text: t('settings.str.stepSafetyReviewHint'),
    });
    const stepTokenComboLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.stepTokenComboLabel'),
    });
    const stepTokenComboHintEl = h('span', {
      className: 'settings-hint-text',
      text: t('settings.str.stepTokenComboHint'),
    });
    const stepColsLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.stepsColsLabel'),
    });

    const stepTurnRailToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.stepTurnRailToggle',
      preset: 'visibility',
      modelValue: 'hide',
      onUpdateModelValue: (val) => {
        draftShowStepTurnRail = val !== 'hide';
        syncStepsSectionMeta();
        void persistStructurePatch(stepsSection, {
          showStepTurnRail: draftShowStepTurnRail,
        });
      },
    });

    const stepAgentBadgeToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.stepAgentBadgeToggle',
      preset: 'visibility',
      modelValue: 'show',
      onUpdateModelValue: (val) => {
        draftShowStepAgentBadge = val !== 'hide';
        syncStepsSectionMeta();
        void persistStructurePatch(stepsSection, {
          showStepAgentBadge: draftShowStepAgentBadge,
        });
      },
    });

    const stepSpeedColorToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.stepSpeedColorToggle',
      preset: 'enable',
      modelValue: 'off',
      onUpdateModelValue: (val) => {
        draftShowStepSpeedColor = val !== 'off';
        syncStepsSectionMeta();
        void persistStructurePatch(stepsSection, {
          showStepSpeedColor: draftShowStepSpeedColor,
        });
      },
    });

    const stepFilterToolbarToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.stepFilterToolbarToggle',
      preset: 'enable',
      modelValue: 'off',
      onUpdateModelValue: (val) => {
        draftShowStepFilterToolbar = val !== 'off';
        syncStepsSectionMeta();
        void persistStructurePatch(stepsSection, {
          showStepFilterToolbar: draftShowStepFilterToolbar,
        });
      },
    });

    const stepSafetyReviewToggle = ToggleSwitch({
      ariaLabelKey: 'settings.str.stepSafetyReviewToggle',
      preset: 'enable',
      modelValue: 'off',
      onUpdateModelValue: (val) => {
        draftShowStepSafetyReview = val !== 'off';
        syncStepsSectionMeta();
        void persistStructurePatch(stepsSection, {
          showStepSafetyReview: draftShowStepSafetyReview,
        });
      },
    });

    function commitStepTokenComboInput() {
      const rawTrimmed = String(stepTokenComboInput.value || '').trim();
      const normFmt = normalizeClientStepTokenComboFormat(rawTrimmed);
      rawStepTokenComboText = normFmt;
      draftStepTokenComboFormat = normFmt;
      stepTokenComboInput.value = normFmt;
      if (rawTrimmed && !draftStepColumns.includes('tokens_custom')) {
        const comboIdx = draftStepColumns.findIndex(
          (k) => k === 'tokens_combo' || k === 'tokens_io_cache'
        );
        if (comboIdx >= 0) {
          const nextCols = [...draftStepColumns];
          nextCols[comboIdx] = 'tokens_custom';
          draftStepColumns = normalizeClientStepColumns(nextCols);
        } else {
          draftStepColumns = normalizeClientStepColumns([...draftStepColumns, 'tokens_custom']);
        }
      }
      syncStepsSectionMeta();
      props.onLayoutChange?.();
      void persistStructurePatch(stepsSection, {
        stepTokenComboFormat: draftStepTokenComboFormat,
        stepTableColumns: draftStepColumns,
      });
    }

    const stepTokenComboInput = h('input', {
      type: 'text',
      className: 'settings-text-input',
      spellcheck: 'false',
      value: rawStepTokenComboText,
      placeholder: t('settings.str.stepTokenComboPlaceholder'),
      'aria-label': t('settings.str.stepTokenComboLabel'),
      onInput: () => {
        rawStepTokenComboText = stepTokenComboInput.value;
        draftStepTokenComboFormat = normalizeClientStepTokenComboFormat(rawStepTokenComboText);
        stepColumnsList.refs.setProps({
          items: draftStepColumns,
          options: getStepColumnOptions(draftStepTokenComboFormat),
          addBtnTextFn: (count, max) => t('settings.str.addStepCol', { count, max }),
        });
        refreshStepsPreview();
      },
      onChange: () => {
        commitStepTokenComboInput();
      },
      onKeydown: (e) => {
        if (e?.key === 'Enter') {
          e.preventDefault();
          stepTokenComboInput.blur();
        }
      },
    });

    const stepColumnsList = EditableSlotList({
      items: draftStepColumns,
      options: getStepColumnOptions(draftStepTokenComboFormat),
      minItems: 2,
      maxItems: 14,
      addBtnTextFn: (count, max) => t('settings.str.addStepCol', { count, max }),
      onPreview: (previewItems) => {
        draftStepColumns = normalizeClientStepColumns(previewItems);
        refreshStepsPreview();
      },
      onChange: (nextItems) => {
        draftStepColumns = normalizeClientStepColumns(nextItems);
        syncStepsSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(stepsSection, {
          stepTableColumns: draftStepColumns,
        });
      },
    });

    const stepsSection = CollapsibleSection({
      collapsible: false,
      icon: 'table',
      title: t('settings.str.stepsSection'),
      badgeText: t('settings.str.stepsBadge', { count: draftStepColumns.length }),
      onReset: () => {
        draftShowStepTurnRail = false;
        draftShowStepAgentBadge = true;
        draftShowStepSpeedColor = false;
        draftShowStepFilterToolbar = false;
        draftShowStepSafetyReview = false;
        draftStepTokenComboFormat = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT;
        rawStepTokenComboText = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT;
        stepTokenComboInput.value = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT;
        draftStepColumns = [...DEFAULT_CLIENT_STEP_COLUMNS];
        syncStepsSectionMeta();
        props.onLayoutChange?.();
        void persistStructurePatch(
          stepsSection,
          {
            showStepTurnRail: false,
            showStepAgentBadge: true,
            showStepSpeedColor: false,
            showStepFilterToolbar: false,
            showStepSafetyReview: false,
            stepTokenComboFormat: DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT,
            stepTableColumns: [...DEFAULT_CLIENT_STEP_COLUMNS],
          },
          'settings.resetDone'
        );
      },
      children: [
        stepsPreviewCanvas,
        h('div', { className: 'settings-divider' }),
        h('div', { className: 'settings-inline-row' }, [
          stepTurnRailLabelEl,
          stepTurnRailToggle.el,
        ]),
        h('div', { className: 'settings-inline-row' }, [
          stepAgentBadgeLabelEl,
          stepAgentBadgeToggle.el,
        ]),
        h('div', { className: 'settings-inline-row' }, [
          stepSpeedColorLabelEl,
          stepSpeedColorToggle.el,
        ]),
        h('div', { className: 'settings-inline-row' }, [
          stepFilterToolbarLabelEl,
          stepFilterToolbarToggle.el,
        ]),
        h('div', { className: 'settings-inline-row' }, [
          stepSafetyReviewLabelEl,
          stepSafetyReviewToggle.el,
        ]),
        stepSafetyReviewHintEl,
        h('div', { className: 'settings-divider' }),
        h('div', { className: 'form-row' }, [
          stepTokenComboLabelEl,
          stepTokenComboInput,
          stepTokenComboHintEl,
        ]),
        h('div', { className: 'form-row' }, [stepColsLabelEl, stepColumnsList.el]),
      ],
    });

    function refreshStepsPreview() {
      if (!isStructureVisible() || activeThirdTab !== 'steps') return;
      const mockData = buildDraftTelemetry();
      const mockSteps = mockData.activeConversation?.recentSteps || [];
      const previewCols =
        document?.activeElement === stepTokenComboInput &&
        String(rawStepTokenComboText || '').trim() &&
        !draftStepColumns.includes('tokens_custom')
          ? normalizeClientStepColumns(
              draftStepColumns.some((k) => k === 'tokens_combo' || k === 'tokens_io_cache')
                ? draftStepColumns.map((k) =>
                    k === 'tokens_combo' || k === 'tokens_io_cache' ? 'tokens_custom' : k
                  )
                : [...draftStepColumns, 'tokens_custom']
            )
          : draftStepColumns;
      stepTablePreview.refs.renderStepTable(
        mockSteps,
        'mock-preview-conv',
        previewCols,
        getEffectiveLocale(),
        {
          effectiveScopes: ['all'],
          hasSubagents: true,
          isMergedMultiAgents: true,
          showStepTurnRail: draftShowStepTurnRail,
          showStepAgentBadge: draftShowStepAgentBadge,
          showStepSpeedColor: draftShowStepSpeedColor,
          showStepSafetyReview: draftShowStepSafetyReview,
          stepTokenComboFormat: draftStepTokenComboFormat,
          displaySettings: mockData.settings,
        }
      );
    }

    function syncStepsSectionMeta() {
      stepTurnRailToggle.setProps({
        modelValue: draftShowStepTurnRail ? 'show' : 'hide',
      });
      stepAgentBadgeToggle.setProps({
        modelValue: draftShowStepAgentBadge ? 'show' : 'hide',
      });
      stepSpeedColorToggle.setProps({
        modelValue: draftShowStepSpeedColor ? 'on' : 'off',
      });
      stepFilterToolbarToggle.setProps({
        modelValue: draftShowStepFilterToolbar ? 'on' : 'off',
      });
      stepSafetyReviewToggle.setProps({
        modelValue: draftShowStepSafetyReview ? 'on' : 'off',
      });
      if (document?.activeElement !== stepTokenComboInput) {
        stepTokenComboInput.value = rawStepTokenComboText;
      }
      stepColumnsList.refs.setProps({
        items: draftStepColumns,
        options: getStepColumnOptions(draftStepTokenComboFormat),
        addBtnTextFn: (count, max) => t('settings.str.addStepCol', { count, max }),
      });
      stepsSection.refs.setBadge(t('settings.str.stepsBadge', { count: draftStepColumns.length }));
      const isDefault =
        draftShowStepTurnRail === false &&
        draftShowStepAgentBadge === true &&
        draftShowStepSpeedColor === false &&
        draftShowStepFilterToolbar === false &&
        draftShowStepSafetyReview === false &&
        draftStepTokenComboFormat === DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT &&
        isSameList(draftStepColumns, DEFAULT_CLIENT_STEP_COLUMNS);
      stepsSection.refs.setResetDisabled(isDefault);
      refreshStepsPreview();
    }

    function syncPreviewTickers() {
      const visible = isStructureVisible();
      if (visible && activeThirdTab === 'hover') {
        hoverPreviewHost.resumeTickers();
      } else {
        hoverPreviewHost.pauseTickers();
      }
      if (visible && activeThirdTab === 'overview') {
        overviewPreviewHost.resumeTickers();
      } else {
        overviewPreviewHost.pauseTickers();
      }
      if (!visible || activeThirdTab !== 'steps') {
        stepTablePreview.refs.hideTurnTip();
      }
    }

    function refreshActivePreview() {
      if (!isStructureVisible()) return;
      if (activeThirdTab === 'mount') refreshMountPreview();
      else if (activeThirdTab === 'hover') refreshHoverPreview();
      else if (activeThirdTab === 'overview') refreshOverviewPreview();
      else if (activeThirdTab === 'steps') refreshStepsPreview();
    }

    function applyActiveThirdTab(nextRawTab) {
      const nextTab = normalizeStructureTabKey(nextRawTab);
      activeThirdTab = nextTab;
      const activeIdx = Math.max(
        0,
        STRUCTURE_THIRD_TABS.findIndex((it) => it.key === nextTab)
      );
      patchStyleVar(thirdNavBar, '--active-third-index', activeIdx);
      for (const [key, entry] of thirdNavBtnMap.entries()) {
        const isActive = key === nextTab;
        patchClasses(entry.btn, { 'is-active': isActive });
        patchAttr(entry.btn, 'aria-selected', isActive ? 'true' : 'false');
      }
      patchAttr(mountSection.el, 'hidden', nextTab !== 'mount');
      patchAttr(hoverSection.el, 'hidden', nextTab !== 'hover');
      patchAttr(overviewSection.el, 'hidden', nextTab !== 'overview');
      patchAttr(stepsSection.el, 'hidden', nextTab !== 'steps');
      refreshActivePreview();
      syncPreviewTickers();
      props.onLayoutChange?.();
    }

    const rootEl = h('div', { className: 'settings-tab-stack' }, [
      mountSection.el,
      hoverSection.el,
      overviewSection.el,
      stepsSection.el,
    ]);

    function renderSettings(
      settings,
      windowBridge = latestWindowBridge,
      hostPlatform = latestHostPlatform,
      cliStatusLine = latestCliStatusLine,
      quotas = latestQuotas
    ) {
      if (!settings) return;
      latestSettings = settings;
      if (windowBridge !== undefined) latestWindowBridge = windowBridge;
      if (hostPlatform) latestHostPlatform = hostPlatform;
      if (cliStatusLine !== undefined) latestCliStatusLine = cliStatusLine;
      if (quotas !== undefined) latestQuotas = quotas;
      draftWindowMountMode = normalizeClientWindowMountMode(
        settings.windowMountMode,
        settings.enableWindowOverlay
      );
      draftPopoverWidthMode = normalizeClientPopoverWidthMode(settings.popoverWidthMode);
      draftPopoverWidth = normalizeClientPopoverWidth(settings.popoverWidth);
      draftEnableCliStatusLine = settings.enableCliStatusLine === true;
      draftCliStatusLineSlots = normalizeClientCliStatusLineSlots(settings.cliStatusLineSlots);
      draftShowTopbarMulti = settings.showTopbarMultiSession !== false;
      draftEnableChatTurnSummary = settings.enableChatTurnSummary !== false;
      draftAutoCloseLocalOnSsh = settings.autoCloseLocalWindowOnSsh === true;
      draftContextAgentMode = normalizeClientContextAgentMode(settings.contextAgentMode);
      draftTopbarSlots = normalizeClientTopbarSlots(settings.topbarCapsuleSlots);
      draftHoverModules = normalizeClientHoverModules(settings.hoverModules);
      draftOverviewModules = normalizeClientOverviewModules(settings.overviewModules);
      draftOverviewMetrics = normalizeClientOverviewMetrics(settings.overviewMetrics);
      draftQuotaResetTimeFormat = normalizeQuotaResetTimeFormat(settings.quotaResetTimeFormat);
      draftQuotaPaceMarker = normalizeQuotaPaceMarker(settings.quotaPaceMarker);
      draftShowStepTurnRail = settings.showStepTurnRail === true;
      draftShowStepAgentBadge = settings.showStepAgentBadge !== false;
      draftShowStepSpeedColor = settings.showStepSpeedColor === true;
      draftShowStepFilterToolbar = settings.showStepFilterToolbar === true;
      draftShowStepSafetyReview = settings.showStepSafetyReview === true;
      draftStepTokenComboFormat = normalizeClientStepTokenComboFormat(
        settings.stepTokenComboFormat
      );
      rawStepTokenComboText = draftStepTokenComboFormat;
      draftStepColumns = normalizeClientStepColumns(settings.stepTableColumns);

      syncMountSectionMeta();
      syncHoverSectionMeta();
      syncOverviewSectionMeta();
      syncStepsSectionMeta();
    }

    function refreshLabels() {
      patchAttr(thirdNavBar, 'aria-label', t('settings.str.thirdTabAria'));
      for (const entry of thirdNavBtnMap.values()) {
        patchText(entry.labelEl, t(entry.labelKey));
      }

      mountSection.refs.setTitle(t('settings.str.mountSection'));
      mountSection.refs.setResetLabel(t('settings.resetBtn'));
      patchText(mountModeLabelEl, t('settings.str.mountMode'));
      patchText(popoverWidthLabelEl, t('settings.str.popoverWidthLabel'));
      popoverWidthStepper.setProps({ ariaLabel: t('settings.str.popoverWidthLabel') });
      patchText(multiToggleLabelEl, t('settings.str.multiToggle'));
      patchText(chatTurnSummaryLabelEl, t('settings.str.chatTurnSummaryToggle'));
      patchText(autoCloseLocalOnSshLabelEl, t('settings.str.autoCloseLocalOnSshToggle'));
      patchText(contextAgentModeLabelEl, t('settings.str.contextAgentModeLabel'));
      patchText(cliCapsuleLabelEl, t('settings.str.cliCapsuleToggle'));
      patchText(cliSlotsLabelEl, t('settings.str.cliSlotsLabel'));
      patchText(capsuleSlotsLabelEl, t('settings.str.capsuleSlotsLabel'));

      hoverSection.refs.setTitle(t('settings.str.hoverSection'));
      hoverSection.refs.setResetLabel(t('settings.resetBtn'));
      patchText(hoverModulesLabelEl, t('settings.str.hoverModulesLabel'));

      overviewSection.refs.setTitle(t('settings.str.overviewSection'));
      overviewSection.refs.setResetLabel(t('settings.resetBtn'));
      patchText(overviewModulesLabelEl, t('settings.str.overviewModulesLabel'));
      patchText(overviewMetricsLabelEl, t('settings.str.overviewMetricsLabel'));
      patchText(overviewMetricsHintEl, t('settings.str.overviewMetricsInactiveHint'));
      patchText(quotaResetTimeFormatLabelEl, t('settings.str.quotaResetTimeFormatLabel'));
      patchText(quotaPaceMarkerLabelEl, t('settings.str.quotaPaceMarkerLabel'));

      stepsSection.refs.setTitle(t('settings.str.stepsSection'));
      stepsSection.refs.setResetLabel(t('settings.resetBtn'));
      patchText(stepTurnRailLabelEl, t('settings.str.stepTurnRailToggle'));
      patchText(stepAgentBadgeLabelEl, t('settings.str.stepAgentBadgeToggle'));
      patchText(stepSpeedColorLabelEl, t('settings.str.stepSpeedColorToggle'));
      patchText(stepFilterToolbarLabelEl, t('settings.str.stepFilterToolbarToggle'));
      stepFilterToolbarToggle.setProps({ ariaLabel: t('settings.str.stepFilterToolbarToggle') });
      patchText(stepSafetyReviewLabelEl, t('settings.str.stepSafetyReviewToggle'));
      patchText(stepSafetyReviewHintEl, t('settings.str.stepSafetyReviewHint'));
      stepSafetyReviewToggle.setProps({ ariaLabel: t('settings.str.stepSafetyReviewToggle') });
      patchText(stepTokenComboLabelEl, t('settings.str.stepTokenComboLabel'));
      patchText(stepTokenComboHintEl, t('settings.str.stepTokenComboHint'));
      patchAttr(stepTokenComboInput, 'placeholder', t('settings.str.stepTokenComboPlaceholder'));
      patchAttr(stepTokenComboInput, 'aria-label', t('settings.str.stepTokenComboLabel'));
      patchText(stepColsLabelEl, t('settings.str.stepsColsLabel'));

      syncMountSectionMeta();
      syncHoverSectionMeta();
      syncOverviewSectionMeta();
      syncStepsSectionMeta();
    }

    let wasStructureVisible = isStructureVisible();
    const unsubUi = uiStore.subscribe(
      (st) => ({
        activeView: getVisibleMonitorView(st),
        settingsSubTab: st.settingsSubTab,
        settingsStructureTab: st.settingsStructureTab,
      }),
      (slice) => {
        const nowVisible =
          slice.activeView === 'settings' && slice.settingsSubTab === 'structure';
        const enteredStructure = nowVisible && !wasStructureVisible;
        wasStructureVisible = nowVisible;
        if (normalizeStructureTabKey(slice.settingsStructureTab) !== activeThirdTab) {
          applyActiveThirdTab(slice.settingsStructureTab);
        } else {
          if (enteredStructure) {
            refreshActivePreview();
          }
          syncPreviewTickers();
        }
      }
    );

    syncMountSectionMeta();
    syncHoverSectionMeta();
    syncOverviewSectionMeta();
    syncStepsSectionMeta();
    applyActiveThirdTab(activeThirdTab);

    onCleanup(() => {
      unsubUi();
      mountBridgeNotice.destroy();
      capsulePreviewWidget.destroy();
      hoverPreviewHost.destroy();
      overviewPreviewHost.destroy();
      stepTablePreview.destroy();
      windowMountSelect.destroy();
      popoverWidthStepper.destroy();
      popoverWidthModeToggle.destroy();
      multiSessionToggle.destroy();
      chatTurnSummaryToggle.destroy();
      autoCloseLocalOnSshToggle.destroy();
      contextAgentModeToggle.destroy();
      cliCapsuleToggle.destroy();
      cliSlotsList.destroy();
      topbarSlotsList.destroy();
      hoverModulesList.destroy();
      overviewModulesList.destroy();
      overviewMetricsList.destroy();
      quotaResetTimeFormatToggle.destroy();
      quotaPaceMarkerToggle.destroy();
      stepTurnRailToggle.destroy();
      stepAgentBadgeToggle.destroy();
      stepSpeedColorToggle.destroy();
      stepFilterToolbarToggle.destroy();
      stepSafetyReviewToggle.destroy();
      stepColumnsList.destroy();
      mountSection.destroy();
      hoverSection.destroy();
      overviewSection.destroy();
      stepsSection.destroy();
    });

    return {
      el: rootEl,
      refs: {
        thirdNavBar,
        capsulePreviewWidget,
        mountBridgeNotice,
        hoverPreviewHost,
        overviewPreviewHost,
        stepTablePreview,
        windowMountSelect,
        multiSessionToggle,
        autoCloseLocalOnSshToggle,
        contextAgentModeToggle,
        cliCapsuleToggle,
        cliStatusGroupEl,
        cliStatusDetailEl,
        cliPreviewEl,
        cliSlotsList,
        cliStatusFooterEl,
        cliStatusHintEl,
        cliStatusActionBtn,
        topbarSlotsList,
        hoverModulesList,
        overviewModulesList,
        overviewMetricsList,
        quotaResetTimeFormatToggle,
        quotaPaceMarkerToggle,
        stepTurnRailToggle,
        stepAgentBadgeToggle,
        stepSpeedColorToggle,
        stepFilterToolbarToggle,
        stepSafetyReviewToggle,
        stepColumnsList,
        mountSection,
        hoverSection,
        overviewSection,
        stepsSection,
        renderSettings,
        refreshLabels,
      },
    };
  },
});
