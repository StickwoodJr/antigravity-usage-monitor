/**
 * @fileoverview UI navigation and view state store.
 */

import { createReactiveStore } from '../core/reactive.js';
import { t } from '../i18n/index.js';

export function getViewTabs() {
  return [
    { value: 'overview', label: t('nav.overview'), icon: 'pulse' },
    { value: 'consumption', label: t('nav.consumption'), icon: 'chart-bar' },
    { value: 'steps', label: t('nav.steps'), icon: 'table' },
    { value: 'settings', label: t('nav.settings'), icon: 'sliders' },
  ];
}

function readLocalUiPref(key, allowed, fallback) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback;
    const raw = window.localStorage.getItem(key);
    return allowed.includes(raw) ? raw : fallback;
  } catch {
    return fallback;
  }
}

function writeLocalUiPref(key, value) {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(key, String(value));
    }
  } catch {
    // 忽略沙盒或无痕模式下的 localStorage 写入失败
  }
}

const VALID_TREND_MODES = ['usage', 'efficiency'];
const VALID_EFF_LENSES = ['score', 'yield', 'waste'];
const VALID_STRATEGY_GROUPS = ['model', 'thinking', 'mode', 'hygiene', 'combo'];

export const uiStore = createReactiveStore({
  activeView: 'overview',
  monitorVisible: true,
  stepsSubTab: 'steps', // 'steps' | 'models'
  settingsSubTab: 'general', // 'general' | 'structure' | 'account' | 'other'
  settingsStructureTab: 'mount', // 'mount' | 'hover' | 'overview' | 'steps'
  selectedAgentScope: 'all', // 'all' | 'main' | <subagent cascadeId>
  ctxInspectorAgentId: 'main', // 'main' | 'auto' | <subagent cascadeId>
  consumptionTrendMode: readLocalUiPref('ag_um_trend_mode', VALID_TREND_MODES, 'usage'),
  efficiencyLens: readLocalUiPref('ag_um_eff_lens', VALID_EFF_LENSES, 'score'),
  strategyGroupBy: readLocalUiPref('ag_um_strategy_group', VALID_STRATEGY_GROUPS, 'model'),
  toast: null, // { id, message, detail, actionLabel, onAction, tone, durationMs }
});

export function setConsumptionTrendMode(mode) {
  const next = VALID_TREND_MODES.includes(mode) ? mode : 'usage';
  writeLocalUiPref('ag_um_trend_mode', next);
  uiStore.setState({ consumptionTrendMode: next });
}

export function setEfficiencyLens(lens) {
  const next = VALID_EFF_LENSES.includes(lens) ? lens : 'score';
  writeLocalUiPref('ag_um_eff_lens', next);
  uiStore.setState({ efficiencyLens: next });
}

export function setStrategyGroupBy(group) {
  const next = VALID_STRATEGY_GROUPS.includes(group) ? group : 'model';
  writeLocalUiPref('ag_um_strategy_group', next);
  uiStore.setState({ strategyGroupBy: next });
}

let toastSeq = 0;

/**
 * 触发全局底部轻量通知条（用于文件导出路径提示、一键定位文件夹及剪贴板复制反馈）。
 *
 * @param {{ message: string, detail?: string, actionLabel?: string, onAction?: (() => void) | null, tone?: 'ok' | 'info' | 'warn', durationMs?: number }} toastConfig
 * @returns {number}
 */
export function showUiToast(toastConfig) {
  if (!toastConfig || !toastConfig.message) return 0;
  toastSeq += 1;
  uiStore.setState({
    toast: {
      id: toastSeq,
      message: String(toastConfig.message),
      detail: toastConfig.detail ? String(toastConfig.detail) : '',
      actionLabel: toastConfig.actionLabel ? String(toastConfig.actionLabel) : '',
      onAction: typeof toastConfig.onAction === 'function' ? toastConfig.onAction : null,
      tone: toastConfig.tone || 'ok',
      durationMs: Number(toastConfig.durationMs) >= 0 ? Number(toastConfig.durationMs) : 5200,
    },
  });
  return toastSeq;
}

export function dismissUiToast(toastId = 0) {
  const cur = uiStore.getState().toast;
  if (!cur) return;
  if (toastId && cur.id !== toastId) return;
  uiStore.setState({ toast: null });
}

export function getVisibleMonitorView(state = uiStore.getState()) {
  return state.monitorVisible ? state.activeView : null;
}
