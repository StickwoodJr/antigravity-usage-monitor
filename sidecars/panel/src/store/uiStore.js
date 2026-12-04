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
const VALID_EFF_ALIGNS = ['turn', 'timeline'];

export const EFFICIENCY_COMPARE_STORAGE_KEY = 'ag-um:eff-compare.v1';
export const EFFICIENCY_COMPARE_PALETTE = Object.freeze([
  '#10b981',
  '#3b82f6',
  '#f59e0b',
  '#a855f7',
  '#f43f5e',
  '#06b6d4',
]);

function normalizeCompareId(rawId) {
  return String(rawId || '').trim().toLowerCase();
}

export function normalizeEfficiencyProjectKey(rawKey) {
  let clean = String(rawKey || '').trim().toLowerCase();
  if (clean.startsWith('project:')) clean = clean.slice('project:'.length).trim();
  return clean;
}

export function makeEfficiencyProjectId(rawKey) {
  const key = normalizeEfficiencyProjectKey(rawKey);
  return key ? `project:${key}` : '';
}

export function isEfficiencyProjectItem(item) {
  if (!item || typeof item !== 'object') return false;
  return item.kind === 'project' || String(item.id || '').toLowerCase().startsWith('project:');
}

function projectNameBasename(raw) {
  const s = String(raw || '').replace(/\\/g, '/').replace(/\/+$/, '').trim();
  if (!s) return '';
  const parts = s.split('/').filter(Boolean);
  return (parts[parts.length - 1] || s).toLowerCase();
}

export function matchesEfficiencyProjectItem(item, { projectKey = '', workspaceKey = '', workspaceName = '', title = '' } = {}) {
  if (!isEfficiencyProjectItem(item)) return false;
  const itemKey = normalizeEfficiencyProjectKey(item.projectKey || item.id);
  const targetKey = normalizeEfficiencyProjectKey(projectKey || workspaceKey || workspaceName || title);
  if (itemKey && targetKey && itemKey === targetKey) return true;
  const itemBase = projectNameBasename(item.workspaceName || item.title || itemKey);
  const targetBase = projectNameBasename(workspaceName || title || targetKey);
  return Boolean(itemBase && targetBase && itemBase === targetBase);
}

function pickNextCompareColor(existingItems) {
  const used = new Set((existingItems || []).map((item) => item?.color).filter(Boolean));
  for (let i = 0; i < EFFICIENCY_COMPARE_PALETTE.length; i += 1) {
    if (!used.has(EFFICIENCY_COMPARE_PALETTE[i])) return EFFICIENCY_COMPARE_PALETTE[i];
  }
  return EFFICIENCY_COMPARE_PALETTE[(existingItems?.length || 0) % EFFICIENCY_COMPARE_PALETTE.length];
}

export function sanitizeEfficiencyCompareItems(list) {
  const src = Array.isArray(list) ? list : [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < src.length; i += 1) {
    const item = src[i];
    const isProj = isEfficiencyProjectItem(item);
    if (isProj) {
      const pKey = normalizeEfficiencyProjectKey(
        item?.projectKey || item?.workspaceKey || item?.id || item?.workspaceName || item?.title
      );
      if (!pKey) continue;
      const id = `project:${pKey}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const label =
        String(item?.title || item?.workspaceName || '').trim() ||
        pKey.split('/').filter(Boolean).pop() ||
        pKey;
      out.push({
        id,
        kind: 'project',
        projectKey: pKey,
        title: label,
        workspaceName: String(item?.workspaceName || label).trim(),
        enabled: item?.enabled !== false,
        color:
          typeof item?.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(item.color)
            ? item.color
            : EFFICIENCY_COMPARE_PALETTE[out.length % EFFICIENCY_COMPARE_PALETTE.length],
      });
    } else {
      const id = normalizeCompareId(item?.id || item?.cascadeId);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        kind: 'conversation',
        title: String(item?.title || '').trim() || `Conversation ${id.slice(0, 8)}`,
        workspaceName: String(item?.workspaceName || item?.project || '').trim(),
        enabled: item?.enabled !== false,
        color:
          typeof item?.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(item.color)
            ? item.color
            : EFFICIENCY_COMPARE_PALETTE[out.length % EFFICIENCY_COMPARE_PALETTE.length],
      });
    }
    if (out.length >= 12) break;
  }
  return out;
}

export function readEfficiencyCompareItems() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(EFFICIENCY_COMPARE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
    return sanitizeEfficiencyCompareItems(list);
  } catch {
    return [];
  }
}

function writeEfficiencyCompareItems(items) {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(
        EFFICIENCY_COMPARE_STORAGE_KEY,
        JSON.stringify({ v: 1, items })
      );
    }
  } catch {
    // 忽略沙盒或无痕模式下的 localStorage 写入失败
  }
}

const initialCompareItems = readEfficiencyCompareItems();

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
  efficiencyAlign: readLocalUiPref('ag_um_eff_align', VALID_EFF_ALIGNS, 'turn'),
  strategyGroupBy: readLocalUiPref('ag_um_strategy_group', VALID_STRATEGY_GROUPS, 'model'),
  efficiencyCompareItems: initialCompareItems,
  efficiencyTabOpen: initialCompareItems.length > 0,
  efficiencyTabActive: false,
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

export function setEfficiencyAlign(align) {
  const next = VALID_EFF_ALIGNS.includes(align) ? align : 'turn';
  writeLocalUiPref('ag_um_eff_align', next);
  uiStore.setState({ efficiencyAlign: next });
}

export function setStrategyGroupBy(group) {
  const next = VALID_STRATEGY_GROUPS.includes(group) ? group : 'model';
  writeLocalUiPref('ag_um_strategy_group', next);
  uiStore.setState({ strategyGroupBy: next });
}

export function addEfficiencyCompareConversation(meta = {}, { activateTab = true } = {}) {
  const id = normalizeCompareId(meta?.id || meta?.cascadeId);
  if (!id) return uiStore.getState().efficiencyCompareItems;
  const cur = Array.isArray(uiStore.getState().efficiencyCompareItems)
    ? uiStore.getState().efficiencyCompareItems
    : [];
  const nextTitle = String(meta?.title || '').trim();
  const nextWs = String(meta?.workspaceName || meta?.project || '').trim();
  const existingIdx = cur.findIndex((item) => item.id === id);
  let nextItems;
  if (existingIdx >= 0) {
    nextItems = cur.map((item, idx) =>
      idx === existingIdx
        ? {
            ...item,
            enabled: true,
            title: nextTitle || item.title,
            workspaceName: nextWs || item.workspaceName,
          }
        : item
    );
  } else {
    nextItems = [
      ...cur.slice(0, 11),
      {
        id,
        kind: 'conversation',
        title: nextTitle || `Conversation ${id.slice(0, 8)}`,
        workspaceName: nextWs,
        enabled: true,
        color: pickNextCompareColor(cur),
      },
    ];
  }
  writeEfficiencyCompareItems(nextItems);
  uiStore.setState({
    efficiencyCompareItems: nextItems,
    ...(activateTab ? { efficiencyTabOpen: true, efficiencyTabActive: true } : {}),
  });
  return nextItems;
}

export function addEfficiencyCompareProject(meta = {}, { activateTab = true } = {}) {
  const projectKey = normalizeEfficiencyProjectKey(
    meta?.projectKey || meta?.workspaceKey || meta?.id || meta?.workspaceName || meta?.title
  );
  if (!projectKey) return uiStore.getState().efficiencyCompareItems;
  const id = `project:${projectKey}`;
  const cur = Array.isArray(uiStore.getState().efficiencyCompareItems)
    ? uiStore.getState().efficiencyCompareItems
    : [];
  const nextLabel =
    String(meta?.title || meta?.workspaceName || '').trim() ||
    projectKey.split('/').filter(Boolean).pop() ||
    projectKey;
  const existingIdx = cur.findIndex((item) =>
    matchesEfficiencyProjectItem(item, {
      projectKey,
      workspaceName: nextLabel,
      title: nextLabel,
    })
  );
  let nextItems;
  if (existingIdx >= 0) {
    nextItems = cur.map((item, idx) =>
      idx === existingIdx
        ? {
            ...item,
            id: item.projectKey?.includes('/') ? item.id : id,
            kind: 'project',
            projectKey: item.projectKey?.includes('/') ? item.projectKey : projectKey,
            enabled: true,
            title: nextLabel || item.title,
            workspaceName: nextLabel || item.workspaceName,
          }
        : item
    );
  } else {
    nextItems = [
      ...cur.slice(0, 11),
      {
        id,
        kind: 'project',
        projectKey,
        title: nextLabel,
        workspaceName: nextLabel,
        enabled: true,
        color: pickNextCompareColor(cur),
      },
    ];
  }
  const hasOnlyProjects = nextItems.length > 0 && nextItems.every((it) => isEfficiencyProjectItem(it));
  if (hasOnlyProjects && cur.length === 0) {
    writeLocalUiPref('ag_um_eff_align', 'timeline');
  }
  writeEfficiencyCompareItems(nextItems);
  uiStore.setState({
    efficiencyCompareItems: nextItems,
    ...(hasOnlyProjects && cur.length === 0 ? { efficiencyAlign: 'timeline' } : {}),
    ...(activateTab ? { efficiencyTabOpen: true, efficiencyTabActive: true } : {}),
  });
  return nextItems;
}

export function toggleEfficiencyCompareConversation(rawId, enabled = null) {
  const id = normalizeCompareId(rawId);
  if (!id) return;
  const cur = Array.isArray(uiStore.getState().efficiencyCompareItems)
    ? uiStore.getState().efficiencyCompareItems
    : [];
  const nextItems = cur.map((item) =>
    item.id === id
      ? { ...item, enabled: enabled === null ? !item.enabled : Boolean(enabled) }
      : item
  );
  writeEfficiencyCompareItems(nextItems);
  uiStore.setState({ efficiencyCompareItems: nextItems });
}

export function removeEfficiencyCompareConversation(rawId) {
  const id = normalizeCompareId(rawId);
  if (!id) return;
  const cur = Array.isArray(uiStore.getState().efficiencyCompareItems)
    ? uiStore.getState().efficiencyCompareItems
    : [];
  const nextItems = cur.filter((item) => item.id !== id);
  writeEfficiencyCompareItems(nextItems);
  uiStore.setState({ efficiencyCompareItems: nextItems });
}

export function clearEfficiencyCompareConversations() {
  writeEfficiencyCompareItems([]);
  uiStore.setState({ efficiencyCompareItems: [] });
}

export function setEfficiencyTabState({ open = null, active = null } = {}) {
  const patch = {};
  if (open !== null) patch.efficiencyTabOpen = Boolean(open);
  if (active !== null) patch.efficiencyTabActive = Boolean(active);
  if (open === false) patch.efficiencyTabActive = false;
  if (Object.keys(patch).length > 0) {
    uiStore.setState(patch);
  }
}

export function syncEfficiencyCompareFromStorage() {
  const items = readEfficiencyCompareItems();
  uiStore.setState({ efficiencyCompareItems: items });
  return items;
}

export function setEfficiencyCompareItems(items, { persist = true } = {}) {
  const cleaned = sanitizeEfficiencyCompareItems(items);
  if (persist) {
    writeEfficiencyCompareItems(cleaned);
  }
  uiStore.setState({ efficiencyCompareItems: cleaned });
  return cleaned;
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
