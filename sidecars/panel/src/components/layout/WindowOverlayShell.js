/**
 * @fileoverview 主窗口双栖挂载外壳 (WindowOverlayShell.js).
 *
 * 采用「分离式双 Shadow Host」架构，彻底规避宿主顶栏层叠上下文 (`z-0` / `overflow: hidden`) 裁切与路由重绘卸载问题：
 * 1. `#ag-usage-monitor-capsule`：轻量顶栏胶囊，优先内嵌停靠至 `[class*="@container/titlebar"]` 右侧按钮组，
 *    支持四级迟滞宽度自适应折叠（`wide` -> `compact` -> `minimal` -> `ring-only`），找不到顶栏时自动回退至右上角固定定位；
 * 2. `#ag-usage-monitor-portal`：常驻 `document.body` 顶层的无遮挡浮层宿主，承载悬停速览卡与完整四标签 `App()` 监控面板，
 *    在宿主切换会话重建顶栏 DOM 时始终保持组件实例、滚动位置与动画状态不丢失。
 */

import {
  LOCAL_ENDPOINT_ID,
  WINDOW_BRIDGE_ENDPOINT_KEY,
  WINDOW_BRIDGE_KEY,
  WINDOW_OVERLAY_KEY,
  WINDOW_OVERLAY_METHODS,
  readInjectedWindowBridge,
} from '../../../shared/window-bridge-protocol.mjs';
import { App } from '../../App.js';
import {
  PANEL_SCALE_FACTORS,
  applyAppearanceToRoot,
  detectHostColorScheme,
  normalizeClientFontScale,
  resolveSettingsModernUi,
} from '../../core/appearance.js';
import { copyPlainTextToClipboard } from '../../core/stepInspector.js';
import {
  h,
  isEventInside,
  patchAttr,
  patchClasses,
  patchText,
} from '../../core/domPatch.js';
import { deliverCdpBridgeResponses, getWindowBridgeConfig } from '../../core/httpClient.js';
import { i18nStore, setI18nLanguage, t } from '../../i18n/index.js';
import { normalizePromptCacheOverlayAlert } from '../../../shared/settings-normalization.mjs';
import {
  evaluatePromptCacheStatus,
  formatPromptCacheContextSummary,
  formatPromptCacheCountdown,
} from '../../../shared/telemetry-display-rules.mjs';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import {
  buildCapsuleSlotContext,
  createCapsuleSlotNode,
  patchCapsuleOdometerText,
  resolveMultiSessionCapsuleState,
  syncCapsuleSlotNodes,
} from '../widgets/CapsuleBarWidget.js';
import { LiveActivityWidget } from '../widgets/LiveActivityWidget.js';
import {
  ChatTurnSummaryBar,
  resolveDefaultTurnSummaryExpanded,
  shouldRenderTurnSummary,
} from '../widgets/ChatTurnSummaryBar.js';
import { createDynamicWidgetHost } from '../../registries/widgetRegistry.js';
import {
  TITLEBAR_CLEAN_STYLE_ID,
  TITLEBAR_SSH_SWITCHER_CSS,
  clearBreadcrumbLayoutAttrs,
  computeTopbarTitlebarPlan,
  createTopbarSshSwitcher,
  detectAuxSidebarOpen,
  findPrimarySidebarToggle,
  syncTitlebarBreadcrumbLayout,
  syncTitlebarRightClusterLayout,
} from './TopbarSshSwitcher.js';
import {
  DEFAULT_CLIENT_HOVER_MODULES,
  extractHostRouteCascadeId,
  fetchTelemetry,
  getDefaultCtxInspectorAgentId,
  isMacHostPlatform,
  normalizeClientHoverModules,
  normalizeClientPopoverWidth,
  normalizeClientPopoverWidthMode,
  normalizeClientTopbarSlots,
  normalizeClientUpdateMode,
  normalizeClientWindowMountMode,
  prefetchConversationView,
  resetTelemetryForEndpointSwitch,
  resolveHostRouteMatch,
  resolveOverlayCtxInspectorAgentId,
  resolveScopedConversation,
  selectConversation,
  startAsyncTelemetryLoop,
  stopAsyncTelemetryLoop,
  telemetryStore,
  triggerPluginUpdate,
} from '../../store/telemetryStore.js';
import {
  setEfficiencyCompareItems,
  syncEfficiencyCompareFromStorage,
  uiStore,
} from '../../store/uiStore.js';

const CAPSULE_HOST_ID = 'ag-usage-monitor-capsule';
const PORTAL_HOST_ID = 'ag-usage-monitor-portal';
const TURN_SUMMARY_HOST_CLASS = 'wm-turn-summary-host';
const FLOATING_CARD_WIDTH = 522;
const POPOVER_BASE_WIDTH = 540;
const POPOVER_MAX_AUTO_WIDTH = 960;
const MULTI_PANEL_WIDTH = 464;

/**
 * 带迟滞区间（Hysteresis）的四阶段顶栏双胶囊响应式宽度计算，避免临界宽度反复跳动。
 * 当左侧多会话入口关闭（`showMulti === false`）时自动释放约 76px 预算给右侧指标胶囊；
 * 当槽位数超过 3 个（4..5 槽）时自动按槽位增量上浮 `wide` 阈值。
 *
 * @param {number} availWidth
 * @param {'wide'|'compact'|'minimal'|'ring-only'} currentMode
 * @param {{ showMulti?: boolean, hasUpdate?: boolean, slotCount?: number }} [options]
 * @returns {'wide'|'compact'|'minimal'|'ring-only'}
 */
export function computeCapsuleLayoutMode(availWidth, currentMode = 'wide', options = undefined) {
  if (availWidth == null || Number.isNaN(availWidth)) return 'wide';
  const showMulti = options?.showMulti !== false;
  const updateReserve = options?.hasUpdate ? 52 : 0;
  const slotCount = Number(options?.slotCount || 3);
  const extraSlotWidth = slotCount > 3 ? (slotCount - 3) * 58 : 0;
  const wideKeep = 256 + extraSlotWidth;
  const wideEnter = 272 + extraSlotWidth;
  const baseEffWidth = showMulti ? availWidth : availWidth + 76;
  const effWidth = baseEffWidth - updateReserve;
  if (currentMode === 'wide') {
    if (baseEffWidth < 78) return 'ring-only';
    if (effWidth < 196) return 'minimal';
    if (effWidth < wideKeep) return 'compact';
    return 'wide';
  }
  if (currentMode === 'compact') {
    if (effWidth >= wideEnter) return 'wide';
    if (baseEffWidth < 78) return 'ring-only';
    if (effWidth < 196) return 'minimal';
    return 'compact';
  }
  if (currentMode === 'minimal') {
    if (effWidth >= wideEnter) return 'wide';
    if (effWidth >= 212) return 'compact';
    if (baseEffWidth < 78) return 'ring-only';
    return 'minimal';
  }
  if (effWidth >= wideEnter) return 'wide';
  if (effWidth >= 212) return 'compact';
  if (baseEffWidth >= 92) return 'minimal';
  return 'ring-only';
}

function findIdeWorkbenchTitlebar() {
  try {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
      return null;
    }
    const workbench = document.querySelector('.monaco-workbench');
    if (!workbench?.querySelector) return null;
    const partTitlebar = workbench.querySelector('.part.titlebar');
    if (!partTitlebar?.querySelector) return null;
    if (partTitlebar.getBoundingClientRect) {
      const pr = partTitlebar.getBoundingClientRect();
      if (pr.width <= 0 || pr.height <= 0) return null;
    }
    const container =
      partTitlebar.querySelector(':scope > .titlebar-container') ||
      partTitlebar.querySelector('.titlebar-container');
    const rightGroup =
      container?.querySelector?.(':scope > .titlebar-right') ||
      container?.querySelector?.('.titlebar-right');
    if (!container || !rightGroup) return null;
    const actionToolbar =
      rightGroup.querySelector?.(':scope > .action-toolbar-container') ||
      rightGroup.querySelector?.('.action-toolbar-container') ||
      null;
    return {
      kind: 'ide-titlebar',
      workbench,
      titlebar: container,
      targetContainer: rightGroup,
      actionToolbar,
    };
  } catch {
    return null;
  }
}

function findHostTitlebar() {
  try {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
      return null;
    }
    let tb = document.querySelector('[data-main-content-header] [class*="@container/titlebar"]');
    if (!tb && typeof document.querySelectorAll === 'function') {
      const all = document.querySelectorAll('[class*="@container/titlebar"]');
      for (const cand of all) {
        if (cand?.getAttribute?.('data-testid') !== 'pane-title-bar') {
          tb = cand;
          break;
        }
      }
      if (!tb && all.length > 0) tb = all[0];
    }
    if (!tb) tb = document.querySelector('[class*="@container/titlebar"]');
    if (tb?.getBoundingClientRect) {
      const r = tb.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
    }
    return tb;
  } catch {
    return null;
  }
}

const COMPOSER_EXCLUDED_ANCESTOR_SELECTOR =
  '.part.titlebar, .part.statusbar, .quick-input-widget, .suggest-widget, .find-widget, .scm-editor, .search-view, [class*="@container/titlebar"]';
const COMPOSER_MODEL_LABEL_RE =
  /\b(?:gemini|claude|gpt|argon|carbon|neon|hydrogen|helix|flash|sonnet|opus|haiku|orchestrator|llama|deepseek|qwen|mistral|model_placeholder|placeholder_m\d+|o[134](?:-\w+)?)\b/i;
const COMPOSER_MODEL_ATTR_RE =
  /\bmodel[-_\s]?(?:select|picker|switch|selector|menu|name)\b/i;
const COMPOSER_MODE_EXACT_RE = /^auto$/i;
const COMPOSER_MODE_TEXT_RE =
  /^(?:auto|ask|manual|supervised|autonomous|always\s*allow|always\s+proceed|proceed\s+in\s+sandbox|request\s+review|default|turbo|safe|yolo|plan|act|review|confirm|normal|fast)(?:\s*mode)?$/i;
const COMPOSER_MODE_ATTR_RE =
  /\b(?:auto(?:nomy|matic)?|execution[-_]?mode|agent[-_]?mode|permission|approval|hitl|policy|mode[-_]?selector|mode[-_]?picker)\b/i;
const COMPOSER_CONTEXT_USAGE_RE = /\bcontext[-_]?usage[-_]?indicator\b/i;
const COMPOSER_ICON_FONT_CLASS_RE =
  /\b(?:codicon|material-symbols(?:-\w+)?|material-icons(?:-\w+)?|lucide(?:-\w+)?)\b/i;

function querySimpleSelectorList(root, selectors) {
  if (!root || typeof root.querySelectorAll !== 'function') return [];
  const seen = new Set();
  const out = [];
  for (const sel of selectors) {
    let list = [];
    try {
      list = root.querySelectorAll(sel) || [];
    } catch {
      list = [];
    }
    for (const item of list) {
      if (item && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

function extractVisibleButtonText(node, isRoot = true) {
  if (!node) return '';
  const tag = String(node.tagName || node.nodeName || '').toLowerCase();
  if (tag === 'svg' || tag === 'style' || tag === 'script') return '';
  if (!isRoot) {
    if (node.getAttribute?.('aria-hidden') === 'true') return '';
    const cls = String(node.className || '');
    if (cls && COMPOSER_ICON_FONT_CLASS_RE.test(cls)) return '';
  }
  if (tag === '#text' || node.nodeType === 3) {
    return String(node.nodeValue ?? node.textContent ?? '');
  }
  const childNodes = node.childNodes || node.children;
  if (!childNodes || childNodes.length === 0) {
    return String(node.textContent || '');
  }
  let acc = '';
  for (const ch of childNodes) {
    acc += ` ${extractVisibleButtonText(ch, false)}`;
  }
  return acc;
}

function cleanComposerButtonText(btn) {
  const raw = extractVisibleButtonText(btn, true)
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return '';
  return raw.replace(/^[⌃⌄▾▴∨∧^<>›‹+\s]+|[⌃⌄▾▴∨∧^<>›‹\s]+$/g, '').trim();
}

function isComposerContextUsageButton(item) {
  if (!item) return false;
  const tid = String(item.btn?.getAttribute?.('data-testid') || '').trim();
  if (tid === 'context-usage-indicator') return true;
  if (item.attrText && COMPOSER_CONTEXT_USAGE_RE.test(item.attrText)) return true;
  return false;
}

function isComposerModelButtonItem(item) {
  if (!item || isComposerContextUsageButton(item)) return false;
  if (item.cleanText && COMPOSER_MODEL_LABEL_RE.test(item.cleanText)) return true;
  if (item.attrText && COMPOSER_MODEL_ATTR_RE.test(item.attrText)) return true;
  return false;
}

function hasExcludedComposerAncestor(el) {
  if (!el) return false;
  if (typeof el.closest === 'function') {
    try {
      if (el.closest(COMPOSER_EXCLUDED_ANCESTOR_SELECTOR)) return true;
    } catch {
      // 忽略选择器异常并回退祖先链遍历
    }
  }
  let cur = el.parentElement || el.parentNode;
  while (cur) {
    const cls = String(cur.className || '');
    if (
      cls.includes('@container/titlebar') ||
      cls.includes('quick-input-widget') ||
      cls.includes('suggest-widget') ||
      cls.includes('find-widget') ||
      cls.includes('scm-editor') ||
      cls.includes('search-view') ||
      (cls.includes('part') && (cls.includes('titlebar') || cls.includes('statusbar')))
    ) {
      return true;
    }
    cur = cur.parentElement || cur.parentNode;
  }
  return false;
}

function isNodeHiddenByStyle(el) {
  if (!el) return true;
  if (el.hasAttribute?.('hidden') || el.getAttribute?.('aria-hidden') === 'true') return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const cs = window.getComputedStyle(el);
      if (cs?.display === 'none' || cs?.visibility === 'hidden') return true;
    } catch {
      // 忽略样式读取异常
    }
  }
  return false;
}

function getInFlowHostChildren(container, capsuleNode, portalNode) {
  const rawChildren = container?.children || [];
  const out = [];
  for (const ch of rawChildren) {
    if (!ch || ch === capsuleNode || ch === portalNode) continue;
    if (ch.id === CAPSULE_HOST_ID || ch.id === PORTAL_HOST_ID) continue;
    if (ch.hasAttribute?.('hidden')) continue;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      try {
        const cs = window.getComputedStyle(ch);
        if (cs?.display === 'none') continue;
        if (cs?.position === 'absolute' || cs?.position === 'fixed') continue;
      } catch {
        // 忽略计算样式异常
      }
    }
    out.push(ch);
  }
  return out;
}

function isHorizontalFlexContainer(el) {
  if (!el) return false;
  const cls = String(el.className || '');
  if (/\b(?:inline-)?flex\b/.test(cls) && !/\bflex-col\b/.test(cls)) return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const cs = window.getComputedStyle(el);
      const disp = String(cs?.display || '');
      const dir = String(cs?.flexDirection || 'row');
      if (disp.includes('flex') && !dir.startsWith('column')) return true;
    } catch {
      // 忽略计算样式异常
    }
  }
  return false;
}

function isSpaceDistributedFlexContainer(el) {
  if (!el) return false;
  const cls = String(el.className || '');
  if (/\bjustify-(?:between|around|evenly)\b/.test(cls)) return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const jc = String(window.getComputedStyle(el)?.justifyContent || '');
      if (jc.includes('space-between') || jc.includes('space-around') || jc.includes('space-evenly')) {
        return true;
      }
    } catch {
      // 忽略计算样式异常
    }
  }
  return false;
}

function buildComposerDockDescriptor(autoBtn, composerCard, bottomRowBtns, capsuleNode, portalNode, patchedNode) {
  if (!autoBtn || !composerCard) return null;
  let item = autoBtn;
  while (
    (item.parentElement || item.parentNode) &&
    (item.parentElement || item.parentNode) !== composerCard &&
    (item.parentElement || item.parentNode) !== document.body
  ) {
    const parent = item.parentElement || item.parentNode;
    const hostSiblings = getInFlowHostChildren(parent, capsuleNode, portalNode);
    if (hostSiblings.length >= 2) break;
    const grandParent = parent.parentElement || parent.parentNode;
    const parentCls = String(parent.className || '');
    const parentInlineMl = String(parent.style?.marginLeft || '').trim();
    const isSingleClusterInSplitRow =
      !/\b(?:relative|ml-auto|ms-auto)\b/.test(parentCls) &&
      parentInlineMl !== 'auto' &&
      isHorizontalFlexContainer(parent) &&
      grandParent &&
      isSpaceDistributedFlexContainer(grandParent) &&
      getInFlowHostChildren(grandParent, capsuleNode, portalNode).length >= 2;
    if (isSingleClusterInSplitRow) {
      break;
    }
    item = parent;
  }

  const anchorNode = item;
  const targetContainer = anchorNode.parentElement || anchorNode.parentNode;
  if (!targetContainer) return null;

  const hostChildren = getInFlowHostChildren(targetContainer, capsuleNode, portalNode);
  const anchorIdx = hostChildren.indexOf(anchorNode);
  const isFirstHostChild = anchorIdx <= 0;

  let needsAutoMarginTransfer = false;
  let patchMarginNode = null;

  if (!isFirstHostChild) {
    const cls = String(anchorNode.className || '');
    const inlineMl = String(anchorNode.style?.marginLeft || '').trim();
    let computedLargeMl = false;
    if (
      patchedNode !== anchorNode &&
      typeof window !== 'undefined' &&
      typeof window.getComputedStyle === 'function'
    ) {
      try {
        const mlPx = parseFloat(window.getComputedStyle(anchorNode)?.marginLeft) || 0;
        const prevSib = hostChildren[anchorIdx - 1];
        const aRect = anchorNode.getBoundingClientRect?.();
        const pRect = prevSib?.getBoundingClientRect?.();
        if (mlPx > 24 && aRect && pRect && aRect.left - pRect.right >= mlPx - 6) {
          computedLargeMl = true;
        }
      } catch {
        // 忽略边距测量异常
      }
    }

    if (
      /\b(?:ml-auto|ms-auto)\b/.test(cls) ||
      inlineMl === 'auto' ||
      patchedNode === anchorNode ||
      computedLargeMl
    ) {
      needsAutoMarginTransfer = true;
      patchMarginNode = anchorNode;
    } else if (isSpaceDistributedFlexContainer(targetContainer)) {
      needsAutoMarginTransfer = true;
    }
  }

  const autoRect = anchorNode.getBoundingClientRect?.() || autoBtn.getBoundingClientRect?.();
  let leftClusterRightEdge = 0;
  if (autoRect && Array.isArray(bottomRowBtns)) {
    for (const entry of bottomRowBtns) {
      if (entry.btn === autoBtn || anchorNode.contains?.(entry.btn)) continue;
      if (entry.rect.left < autoRect.left - 2 && entry.rect.right <= autoRect.left + 4) {
        if (entry.rect.right > leftClusterRightEdge) {
          leftClusterRightEdge = entry.rect.right;
        }
      }
    }
  }

  return {
    kind: 'composer',
    workbench: null,
    titlebar: composerCard,
    targetContainer,
    actionToolbar: patchMarginNode,
    anchorNode,
    needsAutoMarginTransfer,
    leftClusterRightEdge,
  };
}

function buildComposerRightEndDockDescriptor(
  leftAnchorBtn,
  composerCard,
  bottomRowBtns,
  capsuleNode,
  portalNode
) {
  if (!leftAnchorBtn || !composerCard) return null;
  const cardRect = composerCard.getBoundingClientRect?.();
  const minRowWidth = cardRect && cardRect.width > 0 ? cardRect.width * 0.65 : 180;
  let toolbarRow = null;
  let cur = leftAnchorBtn.parentElement || leftAnchorBtn.parentNode;
  for (let d = 0; d < 8 && cur && cur !== composerCard && cur !== document.body; d += 1) {
    const r = cur.getBoundingClientRect?.();
    if (r && r.width >= minRowWidth && r.height > 0 && r.height <= 60 && isHorizontalFlexContainer(cur)) {
      toolbarRow = cur;
      break;
    }
    cur = cur.parentElement || cur.parentNode;
  }
  if (!toolbarRow) {
    const p = leftAnchorBtn.parentElement || leftAnchorBtn.parentNode;
    if (!p || !isHorizontalFlexContainer(p)) return null;
    toolbarRow = p;
  }

  let leftClusterRightEdge = 0;
  if (Array.isArray(bottomRowBtns)) {
    for (const entry of bottomRowBtns) {
      if (entry?.rect?.right > leftClusterRightEdge) {
        leftClusterRightEdge = entry.rect.right;
      }
    }
  }

  const rowChildren = getInFlowHostChildren(toolbarRow, capsuleNode, portalNode);
  const lastChild = rowChildren.length >= 2 ? rowChildren[rowChildren.length - 1] : null;
  if (
    lastChild &&
    !lastChild.contains?.(leftAnchorBtn) &&
    isHorizontalFlexContainer(lastChild) &&
    getInFlowHostChildren(lastChild, capsuleNode, portalNode).length === 0
  ) {
    return {
      kind: 'composer',
      workbench: null,
      titlebar: composerCard,
      targetContainer: lastChild,
      actionToolbar: null,
      anchorNode: null,
      needsAutoMarginTransfer: false,
      leftClusterRightEdge,
    };
  }

  return {
    kind: 'composer',
    workbench: null,
    titlebar: composerCard,
    targetContainer: toolbarRow,
    actionToolbar: null,
    anchorNode: null,
    needsAutoMarginTransfer: true,
    leftClusterRightEdge,
  };
}

function collectComposerBottomButtons(container, editorEl, editorRect, capsuleNode, portalNode) {
  const rawBtns = querySimpleSelectorList(container, ['button', '[role="button"]', '[aria-haspopup]']);
  const hostBtns = [];
  for (const btn of rawBtns) {
    if (!btn || btn === editorEl || editorEl?.contains?.(btn)) continue;
    if (editorEl && btn.contains?.(editorEl)) continue;
    if (
      btn.id === CAPSULE_HOST_ID ||
      btn.id === PORTAL_HOST_ID ||
      capsuleNode?.contains?.(btn) ||
      portalNode?.contains?.(btn)
    ) {
      continue;
    }
    if (isNodeHiddenByStyle(btn)) continue;
    // 仅排除嵌套在真实紧凑按钮内部的图标/子触发器，避免外层卡片级 role="button" 误杀工具栏按钮
    let nestedInBtn = false;
    let p = btn.parentElement || btn.parentNode;
    while (p && p !== container) {
      const pTag = String(p.tagName || '').toLowerCase();
      if (pTag === 'button') {
        nestedInBtn = true;
        break;
      }
      if (
        (p.getAttribute?.('role') === 'button' || p.hasAttribute?.('aria-haspopup')) &&
        !(editorEl && p.contains?.(editorEl))
      ) {
        const pr = p.getBoundingClientRect?.();
        if (pr && pr.height > 0 && pr.height <= 48 && pr.width > 0 && pr.width <= 360) {
          nestedInBtn = true;
          break;
        }
      }
      p = p.parentElement || p.parentNode;
    }
    if (nestedInBtn) continue;

    const br = btn.getBoundingClientRect?.();
    if (!br || br.width <= 0 || br.height <= 0 || br.height > 48) continue;
    const centerY = (br.top + br.bottom) / 2;
    if (editorRect && centerY < editorRect.top - 4) continue;
    hostBtns.push({
      btn,
      rect: br,
      centerY,
      centerX: (br.left + br.right) / 2,
      cleanText: cleanComposerButtonText(btn),
      attrText: `${btn.getAttribute?.('data-testid') || ''} ${btn.getAttribute?.('aria-label') || ''} ${btn.getAttribute?.('title') || ''}`.trim(),
    });
  }
  if (hostBtns.length === 0) return [];
  let maxCenterY = -Infinity;
  for (const item of hostBtns) {
    if (item.centerY > maxCenterY) maxCenterY = item.centerY;
  }
  const bottomBand = hostBtns.filter((item) => Math.abs(item.centerY - maxCenterY) <= 22);
  bottomBand.sort((a, b) => a.rect.left - b.rect.left);
  return bottomBand;
}

function pickAutoButtonFromRow(bottomRowBtns, containerRect, options = undefined) {
  if (!Array.isArray(bottomRowBtns) || bottomRowBtns.length === 0) return null;
  const requireModelForFallback = Boolean(options?.requireModelForFallback);
  const rightSplitX = containerRect ? containerRect.left + containerRect.width * 0.35 : 0;
  const rightFirst = [
    ...bottomRowBtns.filter((b) => b.centerX >= rightSplitX),
    ...bottomRowBtns.filter((b) => b.centerX < rightSplitX),
  ];

  // Tier 1: 精确文本 Auto / 自动 匹配
  for (const item of rightFirst) {
    if (isComposerContextUsageButton(item)) continue;
    if (COMPOSER_MODE_EXACT_RE.test(item.cleanText)) {
      return { btn: item.btn, tier: 1 };
    }
  }

  // Tier 2: 执行/权限模式文案或无障碍语义属性匹配（排除模型选择器与原生上下文占用指示器按钮）
  for (const item of rightFirst) {
    if (isComposerContextUsageButton(item) || isComposerModelButtonItem(item)) continue;
    if (
      (item.cleanText && COMPOSER_MODE_TEXT_RE.test(item.cleanText)) ||
      (item.attrText && COMPOSER_MODE_ATTR_RE.test(item.attrText))
    ) {
      return { btn: item.btn, tier: 2 };
    }
  }

  const hasModelBtn = bottomRowBtns.some(isComposerModelButtonItem);

  // Tier 3: 几何右簇首按钮兜底（适配 Antigravity IDE 无 Auto 按钮、右侧为发送/语音按钮的输入栏布局）
  if (bottomRowBtns.length >= 2 && (!requireModelForFallback || hasModelBtn)) {
    let maxGap = -Infinity;
    let splitIdx = -1;
    for (let i = 1; i < bottomRowBtns.length; i += 1) {
      const gap = bottomRowBtns[i].rect.left - bottomRowBtns[i - 1].rect.right;
      if (gap > maxGap) {
        maxGap = gap;
        splitIdx = i;
      }
    }
    if (splitIdx >= 1 && maxGap >= 16) {
      return { btn: bottomRowBtns[splitIdx].btn, tier: 3 };
    }
  }

  // Tier 4: 输入为空时若右侧发送按钮暂时隐藏、仅左侧存在模型选择器按钮，停靠至工具栏最右侧
  if (hasModelBtn && containerRect && containerRect.width >= 200) {
    const lastItem = bottomRowBtns[bottomRowBtns.length - 1];
    if (lastItem.rect.right <= containerRect.left + containerRect.width * 0.72) {
      return { btn: null, leftAnchorBtn: lastItem.btn, tier: 4 };
    }
  }

  return null;
}

function resolveComposerEditorRect(ed) {
  const er = ed?.getBoundingClientRect?.();
  if (er && er.width >= 80 && er.height >= 12) return er;
  let cur = ed;
  for (let d = 0; d < 6 && cur; d += 1) {
    if (String(cur.className || '').includes('monaco-editor')) {
      const mr = cur.getBoundingClientRect?.();
      if (mr && mr.width >= 80 && mr.height >= 12) return mr;
      break;
    }
    cur = cur.parentElement || cur.parentNode;
  }
  return er || null;
}

function findHostComposerAutoTarget(capsuleNode = null, portalNode = null, patchedNode = null) {
  try {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
      return null;
    }
    const capEl = capsuleNode || document.getElementById?.(CAPSULE_HOST_ID) || null;
    const porEl = portalNode || document.getElementById?.(PORTAL_HOST_ID) || null;
    const activeRouteId = extractHostRouteCascadeId();

    // 1. 优先从活跃会话的输入框编辑器向上定位底部工具栏与 Auto / 右簇发送按钮
    const rawEditors = querySimpleSelectorList(document, [
      'textarea',
      '[contenteditable]',
      '[role="textbox"]',
      '[data-lexical-editor]',
      '.ProseMirror',
      '.monaco-editor',
    ]);
    const scoredEditors = [];
    for (const ed of rawEditors) {
      if (!ed || capEl?.contains?.(ed) || porEl?.contains?.(ed)) continue;
      if (ed.hasAttribute?.('contenteditable')) {
        const ce = String(ed.getAttribute('contenteditable') || '').trim().toLowerCase();
        if (ce === 'false' && ed.getAttribute?.('role') !== 'textbox') continue;
      }
      if (isNodeHiddenByStyle(ed) || hasExcludedComposerAncestor(ed)) continue;
      const er = resolveComposerEditorRect(ed);
      if (!er || er.width < 100 || er.height < 12 || er.height > 540) continue;

      let score = Math.min(1200, er.width) + Math.max(0, er.bottom) * 0.2;
      if (activeRouteId) {
        let anc = ed.parentElement || ed.parentNode;
        while (anc) {
          const cid = anc.getAttribute?.('data-cascade-id');
          if (cid) {
            score += cid === activeRouteId ? 4000 : -2000;
            break;
          }
          anc = anc.parentElement || anc.parentNode;
        }
      }
      if (
        document.activeElement &&
        (ed === document.activeElement || ed.contains?.(document.activeElement))
      ) {
        score += 1000;
      }
      scoredEditors.push({ ed, rect: er, score });
    }
    scoredEditors.sort((a, b) => b.score - a.score);

    for (const { ed, rect: er } of scoredEditors) {
      const isMonacoCandidate = String(ed.className || '').includes('monaco-editor') ||
        String(ed.className || '').includes('inputarea');
      let tier3Candidate = null;
      let tier4Candidate = null;
      let cur = ed.parentElement || ed.parentNode;
      for (let depth = 0; depth < 18 && cur; depth += 1) {
        if (cur === document.body || cur === document.documentElement) break;
        const tag = String(cur.tagName || '').toLowerCase();
        if (tag === 'main' || String(cur.className || '').includes('monaco-workbench')) break;
        const cr = cur.getBoundingClientRect?.();
        if (cr && cr.height > 680) break;
        if (cr && cr.width >= 180 && cr.height > 0) {
          const bottomRowBtns = collectComposerBottomButtons(cur, ed, er, capEl, porEl);
          const picked = pickAutoButtonFromRow(bottomRowBtns, cr, {
            requireModelForFallback: isMonacoCandidate,
          });
          if (picked) {
            if (picked.tier <= 2) {
              const desc = buildComposerDockDescriptor(
                picked.btn,
                cur,
                bottomRowBtns,
                capEl,
                porEl,
                patchedNode
              );
              if (desc) return desc;
            } else if (picked.tier === 3 && !tier3Candidate) {
              tier3Candidate = { btn: picked.btn, card: cur, bottomRowBtns };
            } else if (picked.tier === 4 && !tier4Candidate) {
              tier4Candidate = { leftAnchorBtn: picked.leftAnchorBtn, card: cur, bottomRowBtns };
            }
          }
        }
        cur = cur.parentElement || cur.parentNode;
      }
      if (tier3Candidate) {
        const desc = buildComposerDockDescriptor(
          tier3Candidate.btn,
          tier3Candidate.card,
          tier3Candidate.bottomRowBtns,
          capEl,
          porEl,
          patchedNode
        );
        if (desc) return desc;
      }
      if (tier4Candidate) {
        const desc = buildComposerRightEndDockDescriptor(
          tier4Candidate.leftAnchorBtn,
          tier4Candidate.card,
          tier4Candidate.bottomRowBtns,
          capEl,
          porEl
        );
        if (desc) return desc;
      }
    }

    // 2. 兜底路径：编辑器自定义封装或暂时只读时，直接扫描底部包含模型选择器或 Auto 按钮的输入工具栏
    const vh = Number(window.innerHeight || 800);
    const allBtns = querySimpleSelectorList(document, ['button', '[role="button"]', '[aria-haspopup]']);
    let modelToolbarFallback = null;
    for (const btn of allBtns) {
      if (!btn || capEl?.contains?.(btn) || porEl?.contains?.(btn)) continue;
      if (isNodeHiddenByStyle(btn) || hasExcludedComposerAncestor(btn)) continue;
      const br = btn.getBoundingClientRect?.();
      if (!br || br.width <= 0 || br.height <= 0 || br.height > 48 || br.top < vh * 0.2) continue;
      const clean = cleanComposerButtonText(btn);
      const attr = `${btn.getAttribute?.('data-testid') || ''} ${btn.getAttribute?.('aria-label') || ''} ${btn.getAttribute?.('title') || ''}`.trim();
      const itemProbe = { cleanText: clean, attrText: attr };
      const isModeBtn =
        COMPOSER_MODE_EXACT_RE.test(clean) ||
        (!isComposerModelButtonItem(itemProbe) &&
          ((clean && COMPOSER_MODE_TEXT_RE.test(clean)) || (attr && COMPOSER_MODE_ATTR_RE.test(attr))));
      const isModelBtn = isComposerModelButtonItem(itemProbe);
      if (!isModeBtn && !isModelBtn) continue;

      let cur = btn.parentElement || btn.parentNode;
      for (let depth = 0; depth < 12 && cur; depth += 1) {
        if (cur === document.body || cur === document.documentElement) break;
        if (String(cur.className || '').includes('monaco-workbench')) break;
        const cr = cur.getBoundingClientRect?.();
        if (!cr || cr.height > 560) break;
        if (cr.width >= 200) {
          const rowBtns = collectComposerBottomButtons(cur, null, null, capEl, porEl);
          if (isModeBtn) {
            const hasModelSibling = rowBtns.some((b) => b.btn !== btn && isComposerModelButtonItem(b));
            if (hasModelSibling) {
              const desc = buildComposerDockDescriptor(btn, cur, rowBtns, capEl, porEl, patchedNode);
              if (desc) return desc;
            }
          } else if (isModelBtn && !modelToolbarFallback) {
            const picked = pickAutoButtonFromRow(rowBtns, cr, { requireModelForFallback: true });
            if (picked) {
              const desc =
                picked.tier <= 3 && picked.btn
                  ? buildComposerDockDescriptor(picked.btn, cur, rowBtns, capEl, porEl, patchedNode)
                  : picked.tier === 4 && picked.leftAnchorBtn
                    ? buildComposerRightEndDockDescriptor(
                        picked.leftAnchorBtn,
                        cur,
                        rowBtns,
                        capEl,
                        porEl
                      )
                    : null;
              if (desc) {
                if (picked.tier <= 2) return desc;
                modelToolbarFallback = desc;
                break;
              }
            }
          }
        }
        cur = cur.parentElement || cur.parentNode;
      }
    }
    if (modelToolbarFallback) return modelToolbarFallback;
  } catch {
    // 忽略输入框探测异常
  }
  return null;
}

function isImmediatelyBeforeNode(node, refNode) {
  if (!node || !refNode) return false;
  if (node.nextElementSibling !== undefined) {
    return node.nextElementSibling === refNode;
  }
  if (node.nextSibling !== undefined) {
    return node.nextSibling === refNode;
  }
  const parent = node.parentElement || node.parentNode;
  if (!parent?.children) return false;
  const idx = Array.prototype.indexOf.call(parent.children, node);
  return idx >= 0 && parent.children[idx + 1] === refNode;
}

function normalizePromptForMatch(raw) {
  return String(raw || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const BLOCK_PROMPT_TAGS = new Set([
  'div',
  'p',
  'br',
  'li',
  'pre',
  'blockquote',
  'section',
  'article',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);

function extractVisiblePromptText(node) {
  if (!node) return '';
  const tag = String(node.tagName || node.nodeName || '').toLowerCase();
  if (tag === 'style' || tag === 'script' || tag === 'svg') return '';
  if (node.hasAttribute?.('data-find-ignore') || node.getAttribute?.('aria-hidden') === 'true') {
    return '';
  }
  const cls = String(node.className || '');
  if (/\bsr-only\b/.test(cls)) return '';
  if (tag === 'br') return ' ';
  if (tag === '#text' || node.nodeType === 3) {
    return String(node.nodeValue ?? node.textContent ?? '');
  }
  const childNodes = node.childNodes || node.children;
  if (!childNodes || childNodes.length === 0) {
    return String(node.textContent || '');
  }
  let acc = '';
  for (const ch of childNodes) {
    const chTag = String(ch?.tagName || ch?.nodeName || '').toLowerCase();
    const chText = extractVisiblePromptText(ch);
    if (!chText) continue;
    if (acc && BLOCK_PROMPT_TAGS.has(chTag)) {
      acc += ' ';
    }
    acc += chText;
  }
  return BLOCK_PROMPT_TAGS.has(tag) ? `${acc} ` : acc;
}

function findPairedUserMessage(agentResponseEl) {
  if (!agentResponseEl) return null;
  const turnContent = agentResponseEl.closest?.('[data-turn-content]');
  if (turnContent?.querySelector) {
    const msg = turnContent.querySelector('[data-testid="user-message"]');
    if (msg) return msg;
  }
  let prev = agentResponseEl.previousElementSibling;
  while (prev) {
    if (prev.getAttribute?.('data-testid') === 'user-message') return prev;
    const nested = prev.querySelector?.('[data-testid="user-message"]');
    if (nested) return nested;
    prev = prev.previousElementSibling;
  }
  return null;
}

const userMsgPromptTextCache = new WeakMap();

function extractUserMessagePromptText(userMsgEl) {
  if (!userMsgEl) return '';
  const contentEl = userMsgEl.querySelector?.('[data-testid="user-message-content"]') || userMsgEl;
  const childCount = contentEl?.childNodes?.length ?? -1;
  const firstLen = contentEl?.firstChild?.nodeValue?.length ?? -1;
  const cached = userMsgPromptTextCache.get(userMsgEl);
  if (
    cached &&
    cached.contentEl === contentEl &&
    cached.childCount === childCount &&
    cached.firstLen === firstLen
  ) {
    return cached.text;
  }
  const text = normalizePromptForMatch(extractVisiblePromptText(contentEl));
  userMsgPromptTextCache.set(userMsgEl, { contentEl, childCount, firstLen, text });
  return text;
}

let cachedConvContainerEl = null;
let cachedConvContainerCascadeId = '';
let cachedConvContainerAt = 0;

function findActiveConversationContainer(routeCascadeId = '') {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return null;
  }
  const targetId = String(routeCascadeId || '').trim().toLowerCase();
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if (
    cachedConvContainerEl &&
    cachedConvContainerEl.isConnected !== false &&
    cachedConvContainerCascadeId === targetId &&
    now - cachedConvContainerAt < 1500 &&
    !cachedConvContainerEl.hidden &&
    !cachedConvContainerEl.hasAttribute?.('hidden') &&
    cachedConvContainerEl.style?.display !== 'none'
  ) {
    const cachedCid = String(cachedConvContainerEl.getAttribute?.('data-cascade-id') || '')
      .trim()
      .toLowerCase();
    if (!targetId || cachedCid === targetId) {
      return cachedConvContainerEl;
    }
  }
  const views = document.querySelectorAll('[data-testid="conversation-view"][data-cascade-id]');
  const visibleViews = [];
  for (const viewEl of views) {
    if (!viewEl || isInsideOwnOverlay(viewEl)) continue;
    if (viewEl.hasAttribute?.('hidden')) continue;
    if (viewEl.getBoundingClientRect) {
      const r = viewEl.getBoundingClientRect();
      if (r.width <= 0 && r.height <= 0) continue;
    }
    const cid = String(viewEl.getAttribute?.('data-cascade-id') || '').trim().toLowerCase();
    if (targetId && cid === targetId) {
      cachedConvContainerEl = viewEl;
      cachedConvContainerCascadeId = targetId;
      cachedConvContainerAt = now;
      return viewEl;
    }
    visibleViews.push(viewEl);
  }
  if (visibleViews.length > 0) {
    const activeEl = document.activeElement || null;
    let resolved = visibleViews[0];
    if (activeEl) {
      const focused = visibleViews.find((v) => v.contains?.(activeEl));
      if (focused) resolved = focused;
    }
    cachedConvContainerEl = resolved;
    cachedConvContainerCascadeId = targetId;
    cachedConvContainerAt = now;
    return resolved;
  }
  cachedConvContainerEl = null;
  cachedConvContainerCascadeId = '';
  cachedConvContainerAt = 0;
  if (isIdeExtensionChatFrame()) {
    return document.body || document.documentElement || null;
  }
  return null;
}

function collectChatDomTurns(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  const nodes = container.querySelectorAll(
    '[data-testid="user-message"], [data-testid="agent-response"]'
  );
  const turns = [];
  let activeTurnUserMsg = null;
  let currentTurnEntry = null;
  for (const el of nodes) {
    if (!el || isInsideOwnOverlay(el)) continue;
    const testId = el.getAttribute?.('data-testid');
    if (testId === 'user-message') {
      activeTurnUserMsg = el;
      currentTurnEntry = null;
      continue;
    }
    if (testId === 'agent-response') {
      const pairedUserMsg = findPairedUserMessage(el) || activeTurnUserMsg;
      const turnContentEl = el.closest?.('[data-turn-content]') || null;
      const isSameTurn = Boolean(
        currentTurnEntry &&
          ((pairedUserMsg && pairedUserMsg === currentTurnEntry.userMsgEl) ||
            (!pairedUserMsg &&
              (!turnContentEl || turnContentEl === currentTurnEntry.turnContentEl)))
      );
      if (isSameTurn) {
        currentTurnEntry.agentResponseEl = el;
      } else {
        const entry = {
          agentResponseEl: el,
          userMsgEl: pairedUserMsg,
          turnContentEl,
          promptText: extractUserMessagePromptText(pairedUserMsg),
          domIndex: turns.length,
        };
        turns.push(entry);
        currentTurnEntry = entry;
      }
    }
  }
  return turns;
}

function preparePromptMatchVariants(raw) {
  const withoutEllipsis = String(raw || '').replace(/(?:\u2026|\.\.\.)+$/g, '');
  const full = normalizePromptForMatch(withoutEllipsis);
  const hasMentionToken = /@\[[^\]]*\]/.test(withoutEllipsis);
  const stripped = hasMentionToken
    ? normalizePromptForMatch(withoutEllipsis.replace(/@\[[^\]]*\]/g, ' '))
    : '';
  return { full, stripped, hasMentionToken };
}

function doesPromptMatchSummary(normDom, rawSummaryPrompt) {
  if (!normDom) return false;
  const { full, stripped, hasMentionToken } = preparePromptMatchVariants(rawSummaryPrompt);
  const candidates = [];
  if (full) candidates.push({ text: full, isStripped: false });
  if (stripped && stripped !== full) candidates.push({ text: stripped, isStripped: true });

  for (const { text: cand, isStripped } of candidates) {
    if (normDom === cand) return true;
    if (cand.length >= 4 && normDom.startsWith(cand)) return true;
    if (normDom.length >= 4 && cand.startsWith(normDom)) return true;
    if (cand.length >= 8) {
      const anchor = cand.slice(0, Math.min(64, cand.length));
      if (normDom.includes(anchor)) return true;
    }
    if (normDom.length >= 8) {
      const domAnchor = normDom.slice(0, Math.min(64, normDom.length));
      if (cand.includes(domAnchor)) return true;
    }
    if (
      (isStripped || hasMentionToken) &&
      cand.length >= 3 &&
      (normDom === cand || normDom.endsWith(` ${cand}`))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Match DOM `[data-testid="agent-response"]` nodes to `activeConversation.turnSummaries`
 * using chronological normalized prompt matching (handling truncated `…` summaries and
 * `@[...]` mention chips) with reverse-alignment fallback for empty/media-only prompts
 * or the latest active turn.
 *
 * @param {Array<{ agentResponseEl?: object, promptText?: string, domIndex?: number }>} domTurns
 * @param {Array<object>} turnSummaries
 * @returns {Array<{ domTurn: object, summary: object, domIndex: number, summaryIndex: number }>}
 */
export function matchDomTurnsToSummaries(domTurns, turnSummaries) {
  if (!Array.isArray(domTurns) || !Array.isArray(turnSummaries)) return [];
  if (domTurns.length === 0 || turnSummaries.length === 0) return [];

  const matchedSummaryByDom = new Map();
  const matchedDomBySummary = new Map();
  let sumCursor = 0;

  // Pass 1: Chronological prompt match
  for (let i = 0; i < domTurns.length; i += 1) {
    const normDom = normalizePromptForMatch(domTurns[i]?.promptText);
    if (!normDom) continue;
    for (let j = sumCursor; j < turnSummaries.length; j += 1) {
      if (matchedDomBySummary.has(j)) continue;
      const rawSumPrompt = turnSummaries[j]?.turnPromptClean;
      if (!normalizePromptForMatch(rawSumPrompt)) continue;
      if (doesPromptMatchSummary(normDom, rawSumPrompt)) {
        matchedSummaryByDom.set(i, j);
        matchedDomBySummary.set(j, i);
        sumCursor = j + 1;
        break;
      }
    }
  }

  // Pass 2: Reverse alignment fallback for empty/media-only prompts or unmatched latest turn
  let j = turnSummaries.length - 1;
  for (let i = domTurns.length - 1; i >= 0 && j >= 0; i -= 1) {
    if (matchedSummaryByDom.has(i)) {
      j = Math.min(j, matchedSummaryByDom.get(i) - 1);
      continue;
    }
    while (j >= 0 && matchedDomBySummary.has(j)) {
      j -= 1;
    }
    if (j < 0) break;
    const normDom = normalizePromptForMatch(domTurns[i]?.promptText);
    const normSum = normalizePromptForMatch(turnSummaries[j]?.turnPromptClean);
    if (!normDom || !normSum) {
      matchedSummaryByDom.set(i, j);
      matchedDomBySummary.set(j, i);
      j -= 1;
    }
  }

  const out = [];
  for (let i = 0; i < domTurns.length; i += 1) {
    if (!matchedSummaryByDom.has(i)) continue;
    const sIdx = matchedSummaryByDom.get(i);
    out.push({
      domTurn: domTurns[i],
      summary: turnSummaries[sIdx],
      domIndex: i,
      summaryIndex: sIdx,
    });
  }
  return out;
}

function isIdeExtensionChatFrame() {
  try {
    if (typeof window === 'undefined') return false;
    if (readInjectedWindowBridge()?.isIdeChatFrame === true) return true;
    return /[?&]extension(?:View|Variant)=/i.test(String(window.location?.search || ''));
  } catch {
    return false;
  }
}

function resolveActiveDockTarget(options = undefined) {
  const settings = telemetryStore.getState().telemetry?.settings;
  const rawMode =
    settings?.windowMountMode ??
    readInjectedWindowBridge()?.mountMode;
  const mountMode =
    options?.mountMode ||
    normalizeClientWindowMountMode(rawMode, settings?.enableWindowOverlay);
  if (isIdeExtensionChatFrame()) {
    if (mountMode !== 'composer') return null;
    return findHostComposerAutoTarget(
      options?.capsuleNode || null,
      options?.portalNode || null,
      options?.patchedNode || null
    );
  }
  if (mountMode === 'composer') {
    const composerTarget = findHostComposerAutoTarget(
      options?.capsuleNode || null,
      options?.portalNode || null,
      options?.patchedNode || null
    );
    if (composerTarget) return composerTarget;
  }
  const ideTarget = findIdeWorkbenchTitlebar();
  if (ideTarget) return ideTarget;
  const titlebar = findHostTitlebar();
  if (!titlebar) return null;
  let targetContainer = titlebar;
  try {
    const rightGroup = titlebar.querySelector(':scope > div.shrink-0') || titlebar.lastElementChild;
    if (rightGroup && rightGroup !== titlebar.firstElementChild) {
      targetContainer = rightGroup;
    }
  } catch {
    // 忽略子选择器不兼容场景
  }
  return {
    kind: 'flow',
    workbench: null,
    titlebar,
    targetContainer,
    actionToolbar: null,
  };
}

function findNativeTopRightAnchor() {
  try {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
      return null;
    }
    const auxToggle = document.querySelector('[data-testid="toggle-aux-sidebar"]');
    if (auxToggle?.closest) {
      return auxToggle.closest('div.absolute.right-0.top-0') || auxToggle;
    }
    const candidates = document.querySelectorAll('button, a, [role="button"]');
    for (const btn of candidates) {
      const text = String(btn.textContent || '').trim();
      if (
        (text === 'Open IDE' || text.includes('Open IDE')) &&
        btn.getBoundingClientRect?.().top < 52
      ) {
        return btn.closest?.('div.flex.items-center, div.absolute.right-0') || btn;
      }
    }
    return document.querySelector('div.absolute.right-0.top-0');
  } catch {
    return null;
  }
}

const SIDEBAR_EXTENSION_LABEL_RE =
  /^usage\s*(?:&\s*speed\s*)?monitor$/i;
const EFFICIENCY_SIDEBAR_LABEL_RE =
  /^(?:usage\s*monitor\s*[-:–—/·]\s*)?usage\s*efficiency$/i;
const SWARM_SIDEBAR_LABEL_RE = /^swarm(?:\s+ui)?$/i;
const PLUGINS_MENU_ITEM_RE = /^plugins\b/i;
let activeSidebarOpenTimers = [];

function clearPendingSidebarOpenTimers() {
  for (const id of activeSidebarOpenTimers) {
    clearTimeout(id);
  }
  activeSidebarOpenTimers = [];
}

function scheduleSidebarOpenTimer(fn, delayMs) {
  const id = setTimeout(() => {
    activeSidebarOpenTimers = activeSidebarOpenTimers.filter((tId) => tId !== id);
    fn();
  }, delayMs);
  activeSidebarOpenTimers.push(id);
  return id;
}

function isHostElementVisible(el) {
  if (!el || el.hasAttribute?.('hidden') || el.getAttribute?.('aria-hidden') === 'true') {
    return false;
  }
  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    if (rect && rect.width === 0 && rect.height === 0) {
      return false;
    }
  }
  return true;
}

function isSidebarTabActive(el) {
  if (!el) return false;
  if (
    el.getAttribute?.('aria-selected') === 'true' ||
    el.getAttribute?.('aria-pressed') === 'true' ||
    el.getAttribute?.('data-active') === 'true' ||
    el.getAttribute?.('data-active') === '1' ||
    el.getAttribute?.('data-state') === 'active'
  ) {
    return true;
  }
  return Boolean(el.classList?.contains?.('active') || el.classList?.contains?.('is-active'));
}

function isInsideOwnOverlay(el) {
  return Boolean(
    el?.closest?.(
      `#${CAPSULE_HOST_ID}, #${PORTAL_HOST_ID}, .${TURN_SUMMARY_HOST_CLASS}, [data-ag-owned="1"], .ag-eff-menu-item, #ag-prism-pinned-tabs`
    )
  );
}

function isInsideChatLink(el) {
  if (!el) return false;
  if (el.tagName?.toLowerCase() === 'a') return true;
  return Boolean(el.closest?.('a, [href], code, pre'));
}

function getElementCenterCoords(el) {
  try {
    const r = el?.getBoundingClientRect?.();
    if (r && (r.width > 0 || r.height > 0)) {
      return {
        clientX: Math.round(r.left + r.width / 2),
        clientY: Math.round(r.top + r.height / 2),
      };
    }
  } catch {}
  return { clientX: 0, clientY: 0 };
}

function dispatchHostEvent(el, type, init = {}) {
  if (!el || typeof el.dispatchEvent !== 'function') return false;
  const coords = getElementCenterCoords(el);
  const fullInit = {
    bubbles: true,
    cancelable: true,
    view: typeof window !== 'undefined' ? window : undefined,
    clientX: coords.clientX,
    clientY: coords.clientY,
    ...init,
  };
  try {
    let ev;
    if (type.startsWith('pointer') && typeof PointerEvent === 'function') {
      ev = new PointerEvent(type, { pointerId: 1, pointerType: 'mouse', isPrimary: true, ...fullInit });
    } else if (type.startsWith('key') && typeof KeyboardEvent === 'function') {
      ev = new KeyboardEvent(type, fullInit);
    } else if (typeof MouseEvent === 'function') {
      ev = new MouseEvent(type, fullInit);
    } else {
      ev = { type, ...fullInit, stopPropagation() {}, preventDefault() {} };
    }
    el.dispatchEvent(ev);
    return true;
  } catch {
    try {
      el.dispatchEvent({ type, ...fullInit, stopPropagation() {}, preventDefault() {} });
      return true;
    } catch {
      return false;
    }
  }
}

function triggerHostElementClick(el) {
  if (!el) return false;
  dispatchHostEvent(el, 'pointerdown', { button: 0, buttons: 1, ctrlKey: false });
  dispatchHostEvent(el, 'mousedown', { button: 0, buttons: 1, ctrlKey: false });
  dispatchHostEvent(el, 'pointerup', { button: 0, buttons: 0, ctrlKey: false });
  dispatchHostEvent(el, 'mouseup', { button: 0, buttons: 0, ctrlKey: false });
  if (typeof el.click === 'function') {
    el.click();
    return true;
  }
  return dispatchHostEvent(el, 'click', { button: 0, ctrlKey: false });
}

function normalizeMenuLabel(raw) {
  return String(raw || '')
    .replace(/[›>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findAllExactMenuCandidates(pattern, root = document) {
  if (!root || typeof root.querySelectorAll !== 'function') {
    return [];
  }
  const seen = new Set();
  const interactive = [];
  const plain = [];
  try {
    const items = root.querySelectorAll(
      '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], button, [role="button"], li, div, span'
    );
    for (const el of items) {
      if (!el || isInsideOwnOverlay(el) || isInsideChatLink(el) || !isHostElementVisible(el)) {
        continue;
      }
      if (typeof el.getBoundingClientRect === 'function') {
        const rect = el.getBoundingClientRect();
        if (rect && (rect.height > 64 || rect.width > 420)) {
          continue;
        }
      }
      const text = normalizeMenuLabel(el.textContent);
      const aria = normalizeMenuLabel(el.getAttribute?.('aria-label'));
      if (!((text && text.length <= 48 && pattern.test(text)) || (aria && pattern.test(aria)))) {
        continue;
      }
      const target =
        el.closest?.(
          '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], button, [role="button"]'
        ) || el;
      if (!target || isInsideOwnOverlay(target) || isInsideChatLink(target) || seen.has(target)) {
        continue;
      }
      seen.add(target);
      const role = String(target.getAttribute?.('role') || '').toLowerCase();
      const tag = String(target.tagName || '').toLowerCase();
      if (
        role === 'menuitem' ||
        role === 'menuitemcheckbox' ||
        role === 'menuitemradio' ||
        role === 'button' ||
        tag === 'button'
      ) {
        interactive.push(target);
      } else {
        plain.push(target);
      }
    }
  } catch {
    return [];
  }
  // Prefer interactive menu items; for plain nodes prefer deeper (last in DOM order) nodes
  return interactive.length > 0 ? interactive : plain.reverse();
}

function findOpenMenuItem(pattern, beforeEls = null, beforeBodyChildren = null) {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return null;
  }
  try {
    // 1. Explicit menu/popover portals
    const menuContainers = document.querySelectorAll(
      '[role="menu"], [role="listbox"], [data-radix-menu-content], [data-radix-popper-content-wrapper], [data-floating-ui-portal], [data-headlessui-state="open"]'
    );
    for (const scope of menuContainers) {
      if (!scope || isInsideOwnOverlay(scope)) continue;
      const matches = findAllExactMenuCandidates(pattern, scope);
      if (matches.length > 0) return matches[0];
    }

    // 2. Newly mounted body portals (custom non-Radix floating menus)
    if (beforeBodyChildren && document.body?.children) {
      const bodyKids = Array.from(document.body.children);
      for (let i = bodyKids.length - 1; i >= 0; i--) {
        const kid = bodyKids[i];
        if (!kid || beforeBodyChildren.has(kid) || isInsideOwnOverlay(kid)) continue;
        const matches = findAllExactMenuCandidates(pattern, kid);
        if (matches.length > 0) return matches[0];
      }
    }

    // 3. Newly mounted exact candidates anywhere in document (only after triggering menu)
    if (beforeEls) {
      const candidates = findAllExactMenuCandidates(pattern, document);
      const fresh = candidates.find((el) => !beforeEls.has(el));
      if (fresh) return fresh;
    }
  } catch {
    return null;
  }
  return null;
}

const EXCLUDED_TRIGGER_LABEL_RE =
  /\b(?:fullscreen|full[\s-]?screen|maximize|unmaximize|minimize|restore|expand|collapse|close|split|pin|unpin)\b|toggle[-_\s]?(?:aux|side)/i;

function findPluginsMenuTrigger(capsuleHostEl = null) {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return null;
  }
  try {
    const auxToggle = document.querySelector('[data-testid="toggle-aux-sidebar"]');
    const titlebar = findHostTitlebar();
    const rightGroup =
      titlebar?.querySelector?.(':scope > div.shrink-0') ||
      titlebar?.lastElementChild ||
      capsuleHostEl?.parentElement ||
      null;

    const isExcludedTrigger = (el) => {
      if (!el || el === auxToggle) return true;
      const label = `${el.getAttribute?.('aria-label') || ''} ${el.getAttribute?.('title') || ''} ${el.getAttribute?.('data-testid') || ''}`;
      return EXCLUDED_TRIGGER_LABEL_RE.test(label);
    };

    const collectButtons = (root) => {
      if (!root?.querySelectorAll) return [];
      return Array.from(root.querySelectorAll('button, [role="button"]')).filter(
        (el) => el && !isExcludedTrigger(el) && !isInsideOwnOverlay(el) && isHostElementVisible(el)
      );
    };

    const hasMenuPopupAttr = (el) => {
      const hasPopup = String(el.getAttribute?.('aria-haspopup') || '').toLowerCase();
      return hasPopup === 'menu' || hasPopup === 'true';
    };

    const hasMenuLabelAttr = (el) => {
      const label = `${el.getAttribute?.('aria-label') || ''} ${el.getAttribute?.('title') || ''} ${el.getAttribute?.('data-testid') || ''}`;
      return /\b(?:overview|plugins?|more|menu)\b/i.test(label);
    };

    const hasOpenClosedStateAttr = (el) => {
      const dataState = el.getAttribute?.('data-state');
      return dataState === 'open' || dataState === 'closed';
    };

    const primaryCandidates = [
      ...collectButtons(capsuleHostEl?.parentElement),
      ...collectButtons(rightGroup),
      ...collectButtons(titlebar),
    ];
    const seen = new Set();
    const uniquePrimary = primaryCandidates.filter((el) => {
      if (seen.has(el)) return false;
      seen.add(el);
      return true;
    });

    const popupMatch = uniquePrimary.find(hasMenuPopupAttr);
    if (popupMatch) return popupMatch;

    const labelMatch = uniquePrimary.find(hasMenuLabelAttr);
    if (labelMatch) return labelMatch;

    if (capsuleHostEl) {
      let next = capsuleHostEl.nextElementSibling;
      while (next) {
        if (!isExcludedTrigger(next) && !isInsideOwnOverlay(next) && isHostElementVisible(next)) {
          const btn =
            next.tagName?.toLowerCase() === 'button' || next.getAttribute?.('role') === 'button'
              ? next
              : next.querySelector?.('button, [role="button"]');
          if (btn && !isExcludedTrigger(btn) && !isInsideOwnOverlay(btn) && isHostElementVisible(btn)) {
            return btn;
          }
        }
        next = next.nextElementSibling;
      }
    }

    const stateMatch = uniquePrimary.find(hasOpenClosedStateAttr);
    if (stateMatch) return stateMatch;

    if (uniquePrimary.length > 0) {
      return uniquePrimary[0];
    }

    if (auxToggle) {
      const prev = auxToggle.previousElementSibling;
      if (prev && !isExcludedTrigger(prev) && !isInsideOwnOverlay(prev) && isHostElementVisible(prev)) {
        const prevBtn =
          prev.tagName?.toLowerCase() === 'button' || prev.getAttribute?.('role') === 'button'
            ? prev
            : prev.querySelector?.('button, [role="button"]');
        if (prevBtn && !isExcludedTrigger(prevBtn) && !isInsideOwnOverlay(prevBtn) && isHostElementVisible(prevBtn)) {
          return prevBtn;
        }
      }

      const auxParentBtns = collectButtons(auxToggle.parentElement);
      if (auxParentBtns.length > 0) {
        return auxParentBtns[auxParentBtns.length - 1];
      }
    }
  } catch {
    return null;
  }
  return null;
}

function findSidebarExtensionTab(labelPattern = SIDEBAR_EXTENSION_LABEL_RE) {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return null;
  }
  const matchesTarget = (el) => {
    if (!el || isInsideOwnOverlay(el) || !isHostElementVisible(el)) return false;
    if (el.closest?.('#ag-prism-pinned-tabs, [data-testid="new-tab-search-input"]')) return false;
    const aria = normalizeMenuLabel(el.getAttribute?.('aria-label'));
    const title = normalizeMenuLabel(el.getAttribute?.('title'));
    const text = normalizeMenuLabel(el.textContent);
    if (/\bclose\b/i.test(aria) || /\bclose\b/i.test(title) || /\bclose\b/i.test(text)) {
      return false;
    }
    return labelPattern.test(aria) || labelPattern.test(title) || labelPattern.test(text);
  };
  try {
    const tabCandidates = document.querySelectorAll('.agy-aux-tab, [role="tab"]');
    for (const el of tabCandidates) {
      if (matchesTarget(el)) return el;
    }
    const auxSplit = document.querySelector?.('[data-testid="aux-pane-split"]');
    if (auxSplit?.querySelectorAll) {
      const auxBtns = auxSplit.querySelectorAll('button, [role="button"], [role="option"]');
      for (const el of auxBtns) {
        if (matchesTarget(el)) return el;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function isCloseButtonElementAlive(el) {
  if (!el || isInsideOwnOverlay(el) || el.hidden === true || el.isConnected === false) {
    return false;
  }
  if (el.getAttribute?.('aria-hidden') === 'true') return false;
  const st = el.style;
  if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
  return true;
}

function doesCloseLabelMatchPattern(rawLabel, labelPattern) {
  const norm = normalizeMenuLabel(rawLabel);
  if (!norm || !/\bclose\b/i.test(norm)) return false;
  const stripped = norm
    .replace(/^\s*close\s+/i, '')
    .replace(/\s+close\s*$/i, '')
    .replace(/\s+tab\s*$/i, '')
    .trim();
  return Boolean(stripped && labelPattern.test(stripped));
}

function isLikelyTabCloseControl(el) {
  if (!el || !isCloseButtonElementAlive(el)) return false;
  if (el.getAttribute?.('role') === 'tab' || el.classList?.contains?.('agy-aux-tab')) {
    return false;
  }
  const label = normalizeMenuLabel(
    `${el.getAttribute?.('aria-label') || ''} ${el.getAttribute?.('title') || ''} ${el.getAttribute?.('data-testid') || ''} ${el.textContent || ''}`
  );
  if (/\b(?:close|dismiss|remove)\b|[×✕✖]/i.test(label)) return true;
  if (!label && el.querySelector?.('svg')) return true;
  return false;
}

function findSidebarExtensionCloseButton(labelPattern = SIDEBAR_EXTENSION_LABEL_RE) {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return null;
  }
  try {
    // 1) Direct Close <Tab Name> aria-label / title match (preferring aux-pane-split)
    const auxSplit = document.querySelector?.('[data-testid="aux-pane-split"]');
    const scopedBtns = auxSplit?.querySelectorAll
      ? Array.from(auxSplit.querySelectorAll('button, [role="button"]'))
      : [];
    const docBtns = Array.from(document.querySelectorAll('button, [role="button"]'));
    const allBtns = scopedBtns.length > 0 ? [...scopedBtns, ...docBtns] : docBtns;
    const seen = new Set();
    for (const btn of allBtns) {
      if (!btn || seen.has(btn)) continue;
      seen.add(btn);
      if (!isCloseButtonElementAlive(btn)) continue;
      if (btn.closest?.('#ag-prism-pinned-tabs')) continue;
      const aria = btn.getAttribute?.('aria-label') || '';
      const title = btn.getAttribute?.('title') || '';
      if (
        doesCloseLabelMatchPattern(aria, labelPattern) ||
        doesCloseLabelMatchPattern(title, labelPattern)
      ) {
        return btn;
      }
    }

    // 2) Close control nested inside the matched tab or in its single-tab wrapper
    const tab = findSidebarExtensionTab(labelPattern);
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
  } catch {
    return null;
  }
  return null;
}

function closeSidebarExtensionTab(labelPattern = SIDEBAR_EXTENSION_LABEL_RE) {
  const closeBtn = findSidebarExtensionCloseButton(labelPattern);
  if (closeBtn) {
    triggerHostElementClick(closeBtn);
    return true;
  }
  const tab = findSidebarExtensionTab(labelPattern);
  if (!tab) return false;
  try {
    dispatchHostEvent(tab, 'pointerenter', { pointerType: 'mouse' });
    dispatchHostEvent(tab, 'mouseenter', {});
    dispatchHostEvent(tab, 'mouseover', {});
  } catch {}
  const hoveredClose = findSidebarExtensionCloseButton(labelPattern);
  if (hoveredClose) {
    triggerHostElementClick(hoveredClose);
    return true;
  }
  scheduleSidebarOpenTimer(() => {
    const delayedClose = findSidebarExtensionCloseButton(labelPattern);
    if (delayedClose) {
      triggerHostElementClick(delayedClose);
    }
  }, 35);
  return true;
}

function ensureAuxPaneExpanded() {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return;
  }
  try {
    const auxSash = document.querySelector('[data-testid="aux-pane-sash"]');
    const auxSplit = document.querySelector('[data-testid="aux-pane-split"]');
    const auxPane = auxSash?.nextElementSibling || auxSplit?.lastElementChild || null;
    if (auxPane?.getBoundingClientRect) {
      const r = auxPane.getBoundingClientRect();
      if (r && r.width > 0 && r.width < 40) {
        const toggle = document.querySelector('[data-testid="toggle-aux-sidebar"]');
        if (toggle && !isInsideOwnOverlay(toggle)) {
          triggerHostElementClick(toggle);
        }
      }
    }
  } catch {}
}

function findPluginsSubmenuTrigger(beforePluginsEls = null, beforeBodyChildren = null) {
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    try {
      const explicit = document.querySelector('[data-testid="plugins-submenu-trigger"]');
      if (explicit && !isInsideOwnOverlay(explicit) && isHostElementVisible(explicit)) {
        return explicit;
      }
    } catch {}
  }
  return findOpenMenuItem(PLUGINS_MENU_ITEM_RE, beforePluginsEls, beforeBodyChildren);
}

function findAuxPaneAddTabButton() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return null;
  }
  try {
    const auxSplit = document.querySelector?.('[data-testid="aux-pane-split"]');
    const auxTabs = Array.from(
      document.querySelectorAll('.agy-aux-tab, [data-testid="aux-pane-split"] [role="tab"]')
    ).filter((el) => el && !isInsideOwnOverlay(el) && isHostElementVisible(el));
    const fallbackTabs =
      auxTabs.length > 0
        ? auxTabs
        : Array.from(document.querySelectorAll('[role="tab"]')).filter(
            (el) =>
              el &&
              !isInsideOwnOverlay(el) &&
              isHostElementVisible(el) &&
              !el.closest?.('#ag-prism-pinned-tabs')
          );

    for (const tab of fallbackTabs) {
      const tablist = tab.closest?.('[role="tablist"]') || tab.parentElement;
      if (!tablist) continue;
      const scope = tablist.parentElement || tablist;
      const btns = Array.from(scope.querySelectorAll('button, [role="button"]')).filter(
        (b) =>
          b &&
          !isInsideOwnOverlay(b) &&
          isHostElementVisible(b) &&
          b.getAttribute?.('role') !== 'tab' &&
          !b.classList?.contains?.('agy-aux-tab')
      );
      for (const b of btns) {
        const label = `${b.getAttribute?.('aria-label') || ''} ${b.getAttribute?.('title') || ''} ${b.getAttribute?.('data-testid') || ''} ${b.textContent || ''}`.trim();
        if (/(?:close|maxim|minim|collapse|dismiss|customize)/i.test(label)) continue;
        if (/(?:add|new|open|plugin|panel|tab|more|\+)/i.test(label) || b.getAttribute?.('aria-haspopup')) {
          return b;
        }
      }
      const nextSib = tablist.nextElementSibling;
      if (nextSib && !isInsideOwnOverlay(nextSib) && isHostElementVisible(nextSib)) {
        const btn =
          nextSib.tagName?.toLowerCase() === 'button' || nextSib.getAttribute?.('role') === 'button'
            ? nextSib
            : nextSib.querySelector?.('button, [role="button"]');
        if (btn && !isInsideOwnOverlay(btn) && isHostElementVisible(btn)) {
          const label = `${btn.getAttribute?.('aria-label') || ''} ${btn.getAttribute?.('title') || ''}`;
          if (!/(?:close|maxim|minim|collapse|dismiss|customize)/i.test(label)) return btn;
        }
      }
    }

    if (auxSplit?.querySelectorAll) {
      const btns = Array.from(auxSplit.querySelectorAll('button, [role="button"]')).filter(
        (b) => b && !isInsideOwnOverlay(b) && isHostElementVisible(b) && !b.classList?.contains?.('agy-aux-tab')
      );
      for (const b of btns) {
        const label = `${b.getAttribute?.('aria-label') || ''} ${b.getAttribute?.('title') || ''} ${b.getAttribute?.('data-testid') || ''} ${b.textContent || ''}`.trim();
        if (/(?:close|maxim|minim|collapse|dismiss|customize)/i.test(label)) continue;
        if (/(?:new\s*tab|add\s*tab|open\s*tab|^\+$)/i.test(label)) {
          return b;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function tryOpenViaAuxPaneAddButton(labelPattern = SIDEBAR_EXTENSION_LABEL_RE) {
  const addBtn = findAuxPaneAddTabButton();
  if (!addBtn) return false;
  clearPendingSidebarOpenTimers();
  const beforeBodyChildren =
    typeof document !== 'undefined' && document.body?.children
      ? new Set(Array.from(document.body.children))
      : null;
  const beforeTargetEls = new Set(findAllExactMenuCandidates(labelPattern, document));
  const beforePluginsEls = new Set(findAllExactMenuCandidates(PLUGINS_MENU_ITEM_RE, document));
  triggerHostElementClick(addBtn);

  let attempts = 0;
  let pluginsHoverAttempts = 0;
  const pollAddMenu = () => {
    attempts += 1;
    const targetItem =
      findOpenMenuItem(labelPattern, beforeTargetEls, beforeBodyChildren) ||
      (() => {
        const direct = findSidebarExtensionTab(labelPattern);
        return direct && !beforeTargetEls.has(direct) ? direct : null;
      })();
    if (targetItem) {
      triggerHostElementClick(targetItem);
      clearPendingSidebarOpenTimers();
      return;
    }
    const pluginsItem = findPluginsSubmenuTrigger(beforePluginsEls, beforeBodyChildren);
    if (pluginsItem) {
      openPluginsSubmenuElement(pluginsItem, pluginsHoverAttempts);
      pluginsHoverAttempts += 1;
    }
    if (attempts < 12) {
      scheduleSidebarOpenTimer(pollAddMenu, 25);
    }
  };
  scheduleSidebarOpenTimer(pollAddMenu, 20);
  return true;
}

function focusOrOpenSidebarExtension(capsuleHostEl = null, labelPattern = SIDEBAR_EXTENSION_LABEL_RE) {
  const existingTab = findSidebarExtensionTab(labelPattern);
  if (existingTab) {
    if (!isSidebarTabActive(existingTab)) {
      triggerHostElementClick(existingTab);
    }
    ensureAuxPaneExpanded();
    return true;
  }

  const immediateMenuItem = findOpenMenuItem(labelPattern, null, null);
  if (immediateMenuItem) {
    triggerHostElementClick(immediateMenuItem);
    return true;
  }

  if (
    openSidebarExtension(capsuleHostEl, labelPattern, {
      onExhausted: () => {
        tryOpenViaAuxPaneAddButton(labelPattern);
      },
    })
  ) {
    return true;
  }

  return tryOpenViaAuxPaneAddButton(labelPattern);
}

function isMenuTriggerCurrentlyOpen(trigger) {
  if (!trigger) return false;
  return (
    trigger.getAttribute?.('aria-expanded') === 'true' ||
    trigger.getAttribute?.('data-state') === 'open'
  );
}

function openPluginsSubmenuElement(pluginsItem, attemptIndex = 0) {
  if (!pluginsItem) return;
  dispatchHostEvent(pluginsItem, 'pointerenter', { pointerType: 'mouse' });
  dispatchHostEvent(pluginsItem, 'pointerover', { pointerType: 'mouse' });
  dispatchHostEvent(pluginsItem, 'pointermove', { pointerType: 'mouse' });
  dispatchHostEvent(pluginsItem, 'mouseenter', {});
  dispatchHostEvent(pluginsItem, 'mouseover', {});
  if (attemptIndex >= 2) {
    pluginsItem.focus?.();
    dispatchHostEvent(pluginsItem, 'keydown', { key: 'ArrowRight', code: 'ArrowRight' });
  }
  if (attemptIndex >= 4) {
    triggerHostElementClick(pluginsItem);
  }
}

function openSidebarExtension(
  capsuleHostEl = null,
  labelPattern = SIDEBAR_EXTENSION_LABEL_RE,
  options = {}
) {
  clearPendingSidebarOpenTimers();

  const immediateMenuItem = findOpenMenuItem(labelPattern, null, null);
  if (immediateMenuItem) {
    triggerHostElementClick(immediateMenuItem);
    return true;
  }

  const menuTrigger = findPluginsMenuTrigger(capsuleHostEl);
  if (menuTrigger) {
    const beforeBodyChildren =
      typeof document !== 'undefined' && document.body?.children
        ? new Set(Array.from(document.body.children))
        : null;
    const beforeTargetEls = new Set(findAllExactMenuCandidates(labelPattern, document));
    const beforePluginsEls = new Set(findAllExactMenuCandidates(PLUGINS_MENU_ITEM_RE, document));

    scheduleSidebarOpenTimer(() => {
      if (!isMenuTriggerCurrentlyOpen(menuTrigger)) {
        dispatchHostEvent(menuTrigger, 'pointerdown', { button: 0, buttons: 1, ctrlKey: false });
        dispatchHostEvent(menuTrigger, 'mousedown', { button: 0, buttons: 1, ctrlKey: false });
      }

      let clickFallbackDispatched = false;
      let attempts = 0;
      let pluginsHoverAttempts = 0;
      const pollStep = () => {
        attempts += 1;
        const targetItem = findOpenMenuItem(
          labelPattern,
          beforeTargetEls,
          beforeBodyChildren
        );
        if (targetItem) {
          triggerHostElementClick(targetItem);
          clearPendingSidebarOpenTimers();
          return;
        }
        const pluginsItem = findPluginsSubmenuTrigger(beforePluginsEls, beforeBodyChildren);
        if (pluginsItem) {
          openPluginsSubmenuElement(pluginsItem, pluginsHoverAttempts);
          pluginsHoverAttempts += 1;
        } else if (!clickFallbackDispatched && !isMenuTriggerCurrentlyOpen(menuTrigger)) {
          clickFallbackDispatched = true;
          dispatchHostEvent(menuTrigger, 'pointerup', { button: 0, buttons: 0, ctrlKey: false });
          dispatchHostEvent(menuTrigger, 'mouseup', { button: 0, buttons: 0, ctrlKey: false });
          if (typeof menuTrigger.click === 'function') {
            menuTrigger.click();
          } else {
            dispatchHostEvent(menuTrigger, 'click', { button: 0, ctrlKey: false });
          }
        }
        if (attempts < 24) {
          scheduleSidebarOpenTimer(pollStep, 25);
        } else if (typeof options?.onExhausted === 'function') {
          try {
            const escTarget = document?.activeElement || document?.body;
            dispatchHostEvent(escTarget, 'keydown', { key: 'Escape', code: 'Escape', keyCode: 27 });
          } catch {}
          scheduleSidebarOpenTimer(() => {
            options.onExhausted();
          }, 30);
        }
      };
      scheduleSidebarOpenTimer(pollStep, 20);
    }, 0);
    return true;
  }

  const existingTab = findSidebarExtensionTab(labelPattern);
  if (existingTab) {
    if (!isSidebarTabActive(existingTab)) {
      triggerHostElementClick(existingTab);
    }
    ensureAuxPaneExpanded();
    return true;
  }
  return false;
}

function getLeftSidebarRightEdge(vw) {
  try {
    if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
      if (document.querySelector('.monaco-workbench')) {
        return 0;
      }
      const navEl = document.querySelector('div[role="navigation"]');
      if (navEl?.getBoundingClientRect) {
        const nr = navEl.getBoundingClientRect();
        if (nr.width > 0 && nr.left <= 8 && nr.right > 0 && nr.right < vw - 280) {
          return Math.ceil(nr.right);
        }
      }
    }
  } catch {
    // 忽略侧栏测量异常
  }
  return 0;
}

const ALERT_RIGHT_SIDEBAR_SELECTORS = [
  '[data-testid="side-panel-sash"]',
  '[data-testid="aux-pane-sash"]',
  '.monaco-workbench .part.auxiliarybar',
  '.monaco-workbench .part.sidebar.right',
  '[data-testid="aux-pane"]',
  '[data-testid="aux-sidebar"]',
  'aside[data-side="right"]',
  'iframe[src*="usage-monitor"]',
  'webview[src*="usage-monitor"]',
];

function isNodeOrAncestorHiddenForAlert(el) {
  for (let node = el; node; node = node.parentElement) {
    if (isNodeHiddenByStyle(node)) return true;
  }
  return false;
}

function getRightSidebarLeftEdgeForAlert(vw) {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return 0;
  }
  const safeVw = Number(vw || 0);
  if (!(safeVw > 320)) return 0;
  const candidates = querySimpleSelectorList(document, ALERT_RIGHT_SIDEBAR_SELECTORS);
  let minLeftEdge = 0;
  for (const el of candidates) {
    if (!el || el.id === CAPSULE_HOST_ID || el.id === PORTAL_HOST_ID) continue;
    if (isNodeOrAncestorHiddenForAlert(el) || !el.getBoundingClientRect) continue;
    const r = el.getBoundingClientRect();
    const isSash = /^(?:side-panel|aux-pane)-sash$/.test(el.getAttribute?.('data-testid') || '');
    const hasUsableBox = isSash ? r.width > 0 || r.height > 0 : r.width >= 120 && r.height > 0;
    if (hasUsableBox && r.left > 24 && r.left < safeVw - 40 && (isSash || r.right >= safeVw - 24)) {
      const edge = Math.floor(r.left);
      if (minLeftEdge === 0 || edge < minLeftEdge) minLeftEdge = edge;
    }
  }
  if (minLeftEdge > 0) return minLeftEdge;
  const tbEl = findHostTitlebar();
  if (tbEl && !isNodeOrAncestorHiddenForAlert(tbEl) && tbEl.getBoundingClientRect) {
    const tr = tbEl.getBoundingClientRect();
    if (tr.width >= 300 && tr.height > 0 && tr.right > 300 && tr.right < safeVw - 160) {
      return Math.floor(tr.right);
    }
  }
  return 0;
}

export function resolveHostChatAlertGeometry(capsuleNode = null, portalNode = null) {
  const vw = Number(typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280);
  const vh = Number(typeof window !== 'undefined' ? window.innerHeight || 800 : 800);

  let paneLeft = 0;
  let paneRight = vw;
  let paneTop = 0;
  const paneBottom = vh;

  if (!isIdeExtensionChatFrame()) {
    const leftEdge = getLeftSidebarRightEdge(vw);
    const rightEdge = getRightSidebarLeftEdgeForAlert(vw);
    if (leftEdge > 0 && leftEdge < vw - 220) {
      paneLeft = leftEdge;
    }
    if (rightEdge > paneLeft + 220) {
      paneRight = Math.min(vw, rightEdge);
    }
    const tbEl = findHostTitlebar();
    if (tbEl && !isNodeOrAncestorHiddenForAlert(tbEl) && tbEl.getBoundingClientRect) {
      const tr = tbEl.getBoundingClientRect();
      if (tr.bottom > 0 && tr.bottom <= 72 && tr.width >= 200) {
        paneTop = Math.round(tr.bottom);
      }
    }
  }

  const paneRect = {
    left: Math.max(0, Math.round(paneLeft)),
    top: Math.max(0, Math.round(paneTop)),
    right: Math.min(vw, Math.round(paneRight)),
    bottom: Math.round(paneBottom),
    width: Math.max(200, Math.round(paneRight - paneLeft)),
    height: Math.max(160, Math.round(paneBottom - paneTop)),
  };

  let composerRect = null;
  if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
    const capEl = capsuleNode || document.getElementById?.(CAPSULE_HOST_ID) || null;
    const porEl = portalNode || document.getElementById?.(PORTAL_HOST_ID) || null;
    const desc = findHostComposerAutoTarget(capEl, porEl);
    const cardRect = desc?.titlebar?.getBoundingClientRect?.();
    if (
      cardRect &&
      cardRect.width >= 180 &&
      cardRect.height >= 36 &&
      cardRect.height <= Math.min(440, paneRect.height * 0.72) &&
      cardRect.top >= paneRect.top + 32 &&
      cardRect.bottom <= vh + 8
    ) {
      composerRect = {
        left: Math.round(cardRect.left),
        top: Math.round(cardRect.top),
        right: Math.round(cardRect.right),
        bottom: Math.round(cardRect.bottom),
        width: Math.round(cardRect.width),
        height: Math.round(cardRect.height),
      };
    } else {
      const rawEditors = querySimpleSelectorList(document, [
        'textarea',
        '[contenteditable="true"]',
        '[role="textbox"]',
        '[data-lexical-editor]',
        '.ProseMirror',
      ]);
      let best = null;
      let bestScore = -Infinity;
      for (const ed of rawEditors) {
        if (!ed || capEl?.contains?.(ed) || porEl?.contains?.(ed)) continue;
        if (isNodeHiddenByStyle(ed) || hasExcludedComposerAncestor(ed)) continue;
        const er = resolveComposerEditorRect(ed);
        if (!er || er.width < 160 || er.height < 16 || er.height > 360) continue;
        if (er.top < paneRect.top + 40 || er.bottom > vh + 8) continue;
        const score = er.bottom + er.width * 0.25;
        if (score > bestScore) {
          bestScore = score;
          let boxRect = er;
          let p = ed.parentElement || ed.parentNode;
          for (let d = 0; d < 4 && p && p !== document.body; d += 1) {
            const pr = p.getBoundingClientRect?.();
            if (
              pr &&
              pr.width >= er.width &&
              pr.width <= paneRect.width - 8 &&
              pr.height >= er.height &&
              pr.height <= Math.min(340, paneRect.height * 0.65)
            ) {
              boxRect = pr;
            }
            p = p.parentElement || p.parentNode;
          }
          best = boxRect;
        }
      }
      if (best) {
        composerRect = {
          left: Math.round(best.left),
          top: Math.round(best.top),
          right: Math.round(best.right),
          bottom: Math.round(best.bottom),
          width: Math.round(best.width),
          height: Math.round(best.height),
        };
      }
    }
  }

  return { paneRect, composerRect };
}

/**
 * 在主窗口挂载双栖顶栏胶囊与完整四标签悬浮面板，并注册 `window.__AGUsageMonitorOverlay` 生命周期句柄。
 */
const CAPSULE_EXCLUDED_CSS_SECTIONS = new Set([
  'src/styles/views-overview.css',
  'src/styles/views-consumption.css',
  'src/styles/views-tables.css',
  'src/styles/views-settings.css',
  'src/styles/controls.css',
]);

let sharedOverlayStyleSheetMemo = { rawCss: '', sheet: null };

function buildSlimCapsuleCss(fullCss) {
  if (!fullCss || !fullCss.includes('/* --- src/styles/')) return fullCss;
  return fullCss
    .split(/(?=\/\* --- src\/styles\/)/)
    .filter((block) => {
      const m = block.match(/^\/\* --- (src\/styles\/[^\s]+) --- \*\//);
      return !m || !CAPSULE_EXCLUDED_CSS_SECTIONS.has(m[1]);
    })
    .join('');
}

function attachShadowStyles(shadowRoot, fullCss, { slimCapsule = false } = {}) {
  if (!shadowRoot) return;
  if (
    fullCss &&
    typeof CSSStyleSheet === 'function' &&
    Array.isArray(shadowRoot.adoptedStyleSheets)
  ) {
    try {
      if (sharedOverlayStyleSheetMemo.rawCss !== fullCss || !sharedOverlayStyleSheetMemo.sheet) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(fullCss);
        sharedOverlayStyleSheetMemo = { rawCss: fullCss, sheet };
      }
      shadowRoot.adoptedStyleSheets = [sharedOverlayStyleSheetMemo.sheet];
      return;
    } catch {
      // 降级到传统 <style> 节点
    }
  }
  const styleEl = document.createElement('style');
  styleEl.textContent = slimCapsule ? buildSlimCapsuleCss(fullCss) : fullCss;
  shadowRoot.appendChild(styleEl);
}

export function mountWindowOverlay() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;

  // 先读取旧实例缓存的遥测快照与展开态（热升级时无缝承接数据与悬停状态，杜绝闪烁或关开），再安全卸载旧实例
  let carryOverTelemetry = null;
  let carryOverTooltipOpen = false;
  let carryOverPopoverOpen = false;
  let carryOverMultiHoverOpen = false;
  let carryOverMultiPinnedOpen = false;
  let carryOverPointer = null;
  try {
    const prevOv = window[WINDOW_OVERLAY_KEY];
    carryOverTelemetry = prevOv?.getTelemetrySnapshot?.() || null;
    carryOverTooltipOpen = Boolean(prevOv?.isHoverOpen?.());
    carryOverPopoverOpen = Boolean(prevOv?.isOpen?.());
    carryOverMultiHoverOpen = Boolean(prevOv?.isMultiHoverOpen?.());
    carryOverMultiPinnedOpen = Boolean(prevOv?.isMultiPinnedOpen?.());
    carryOverPointer = prevOv?.getLastPointer?.() || null;
    prevOv?.[WINDOW_OVERLAY_METHODS.dispose]?.();
  } catch {
    // 忽略旧实例卸载异常
  }
  try {
    document.getElementById(CAPSULE_HOST_ID)?.remove?.();
    document.getElementById(PORTAL_HOST_ID)?.remove?.();
  } catch {
    // 忽略残留节点清理异常
  }

  const bridgeConfig = getWindowBridgeConfig();
  const bundleVersion = String(bridgeConfig?.bundleVersion || '');
  const stylesCss = String(bridgeConfig?.stylesCss || '');
  const activeBridgeEndpointId = String(
    bridgeConfig?.[WINDOW_BRIDGE_ENDPOINT_KEY] || LOCAL_ENDPOINT_ID
  );
  const reusableCarryOver =
    carryOverTelemetry &&
    String(carryOverTelemetry?.endpoint?.id || LOCAL_ENDPOINT_ID) === activeBridgeEndpointId
      ? carryOverTelemetry
      : null;
  const seedTelemetry =
    (bridgeConfig?.initialTelemetry && typeof bridgeConfig.initialTelemetry === 'object'
      ? bridgeConfig.initialTelemetry
      : null) || reusableCarryOver;
  if (bridgeConfig?.initialTelemetry) {
    delete bridgeConfig.initialTelemetry;
  }
  if (seedTelemetry) {
    setI18nLanguage(seedTelemetry?.settings?.language);
    telemetryStore.setState({
      telemetry: seedTelemetry,
      minuteTick: Math.floor(Date.now() / 30000),
      syncState: 'idle',
    });
  } else {
    setI18nLanguage(telemetryStore.getState().telemetry?.settings?.language);
  }

  let disposed = false;
  let popoverOpen = false;
  let tooltipOpen = false;
  let multiOpen = false;
  let multiPinned = false;
  let hoverLeaveTimer = null;
  let multiLeaveTimer = null;
  let hasPointerCoords = Boolean(
    carryOverPointer &&
      Number.isFinite(carryOverPointer.x) &&
      Number.isFinite(carryOverPointer.y)
  );
  let lastPointerX = hasPointerCoords ? carryOverPointer.x : -1;
  let lastPointerY = hasPointerCoords ? carryOverPointer.y : -1;
  let layoutMode = 'wide';
  let observedTitlebar = null;
  let dockRafId = 0;
  let lastObservedRouteId = extractHostRouteCascadeId();

  function recordPointerCoords(e) {
    if (e && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
      lastPointerX = e.clientX;
      lastPointerY = e.clientY;
      hasPointerCoords = true;
    }
  }

  function isPointerStillInCapsule() {
    if (!hasPointerCoords || document.hidden || !capsuleBtn.getBoundingClientRect) {
      return false;
    }
    const r = capsuleBtn.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    let rightBound = r.right;
    if (!topbarUpdateBtn.hasAttribute('hidden') && topbarUpdateBtn.getBoundingClientRect) {
      const ur = topbarUpdateBtn.getBoundingClientRect();
      if (ur.width > 0 && ur.height > 0) {
        rightBound = Math.max(rightBound, ur.right);
      }
    }
    return (
      lastPointerX >= r.left - 1 &&
      lastPointerX <= rightBound + 1 &&
      lastPointerY >= r.top - 1 &&
      lastPointerY <= r.bottom + 1
    );
  }

  function isPointerInMultiZone() {
    if (!hasPointerCoords || document.hidden || multiBtn.hasAttribute('hidden')) {
      return false;
    }
    const bridgePad = multiOpen ? 12 : 1;
    if (multiBtn.getBoundingClientRect) {
      const mr = multiBtn.getBoundingClientRect();
      if (
        mr.width > 0 &&
        mr.height > 0 &&
        lastPointerX >= mr.left - 1 &&
        lastPointerX <= mr.right + 1 &&
        lastPointerY >= mr.top - bridgePad &&
        lastPointerY <= mr.bottom + bridgePad
      ) {
        return true;
      }
    }
    if (multiOpen && multiPanelEl.getBoundingClientRect) {
      const pr = multiPanelEl.getBoundingClientRect();
      if (
        pr.width > 0 &&
        pr.height > 0 &&
        lastPointerX >= pr.left - 1 &&
        lastPointerX <= pr.right + 1 &&
        lastPointerY >= pr.top - 8 &&
        lastPointerY <= pr.bottom + 12
      ) {
        return true;
      }
    }
    return false;
  }

  function scheduleMultiHoverClose() {
    if (multiLeaveTimer) {
      clearTimeout(multiLeaveTimer);
    }
    multiLeaveTimer = setTimeout(() => {
      multiLeaveTimer = null;
      if (disposed || multiPinned || !multiOpen) return;
      let nativeHover = false;
      try {
        nativeHover = Boolean(
          multiBtn.matches?.(':hover') || multiPanelEl.matches?.(':hover')
        );
      } catch {
        nativeHover = false;
      }
      if (nativeHover || isPointerInMultiZone()) {
        return;
      }
      setMultiOpen(false);
    }, 90);
  }

  function inspectSessionInMonitor(cascadeId) {
    if (!cascadeId || cascadeId === 'current') return;
    uiStore.setState({
      activeView: 'overview',
      selectedAgentScope: 'all',
      ctxInspectorAgentId: getDefaultCtxInspectorAgentId(
        telemetryStore.getState().telemetry?.settings
      ),
    });
    void selectConversation(cascadeId);
    setMultiOpen(false);
    setPopoverOpen(true);
  }

  // --- 1. 创建顶栏/输入框双胶囊 Shadow Host（左：多会话实时信息；右：单会话指标胶囊） ---
  let titlebarCleanStyleEl = null;
  function ensureTitlebarCleanStyle() {
    if (disposed || typeof document === 'undefined') return;
    if (titlebarCleanStyleEl && titlebarCleanStyleEl.isConnected !== false) return;
    try {
      const existing = document.getElementById?.(TITLEBAR_CLEAN_STYLE_ID);
      if (existing) {
        if (existing.textContent !== TITLEBAR_SSH_SWITCHER_CSS) {
          existing.textContent = TITLEBAR_SSH_SWITCHER_CSS;
        }
        titlebarCleanStyleEl = existing;
        return;
      }
      const head = document.head || document.documentElement;
      if (!head || typeof document.createElement !== 'function') return;
      const styleEl = document.createElement('style');
      styleEl.id = TITLEBAR_CLEAN_STYLE_ID;
      styleEl.textContent = TITLEBAR_SSH_SWITCHER_CSS;
      head.appendChild(styleEl);
      titlebarCleanStyleEl = styleEl;
    } catch {}
  }

  const topbarSshSwitcher = createTopbarSshSwitcher({
    doc: document,
    win: typeof window !== 'undefined' ? window : null,
    onBeforeOpen: () => {
      setPopoverOpen(false);
      setTooltipOpen(false);
      setMultiOpen(false);
    },
  });

  let resolvedSshRemoteHost = '';
  let sshRemoteStateProbeStarted = false;
  let titlebarStackedState = false;
  let titlebarSshCompactState = 'full';
  let lastDesktopTitlebarPlan = null;
  let sshBadgeSyncRafId = 0;
  let sshSidebarAttrObserver = null;
  let sshSidebarResizeObserver = null;
  let observedSshSidebarFirstPane = null;
  let observedSshSidebarTargetsKey = '';
  let observedSshSidebarTargetRefs = [];

  function disconnectSshSidebarObservers() {
    if (sshBadgeSyncRafId && typeof cancelAnimationFrame === 'function') {
      try {
        cancelAnimationFrame(sshBadgeSyncRafId);
      } catch {}
      sshBadgeSyncRafId = 0;
    }
    try {
      sshSidebarAttrObserver?.disconnect?.();
    } catch {}
    sshSidebarAttrObserver = null;
    try {
      sshSidebarResizeObserver?.disconnect?.();
    } catch {}
    sshSidebarResizeObserver = null;
    if (observedSshSidebarFirstPane) {
      try {
        observedSshSidebarFirstPane.removeEventListener?.('transitionend', onSshSidebarTransitionEnd);
      } catch {}
      observedSshSidebarFirstPane = null;
    }
    observedSshSidebarTargetsKey = '';
    observedSshSidebarTargetRefs = [];
  }

  function scheduleTopLeftSshBadgeSync() {
    if (disposed) return;
    const rafFn =
      (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame.bind(window)
        : null) || (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null);
    if (rafFn) {
      if (sshBadgeSyncRafId) return;
      sshBadgeSyncRafId = rafFn(() => {
        sshBadgeSyncRafId = 0;
        if (!disposed) syncTopLeftSshBadge();
      });
      return;
    }
    syncTopLeftSshBadge();
  }

  function onSshSidebarTransitionEnd(e) {
    if (disposed) return;
    const prop = String(e?.propertyName || '');
    if (prop && prop !== 'width' && prop !== 'left' && prop !== 'visibility' && prop !== 'transform') {
      return;
    }
    scheduleTopLeftSshBadgeSync();
  }

  function ensureSshSidebarObservers() {
    if (disposed || typeof document === 'undefined') return;
    const sidebarSplit = document.querySelector?.('[data-testid="sidebar-split"]') || null;
    const firstPane = sidebarSplit?.firstElementChild || null;
    const peekSurface =
      firstPane?.querySelector?.('[data-peek-surface]') ||
      document.querySelector?.('[data-peek-surface]') ||
      null;
    const primaryToggle = findPrimarySidebarToggle(document);
    const popoverBackdrop = document.querySelector?.('[data-testid="sidebar-popover-backdrop"]') || null;
    const popoverDrawer = popoverBackdrop?.nextElementSibling || null;

    if (observedSshSidebarFirstPane !== firstPane) {
      if (observedSshSidebarFirstPane) {
        try {
          observedSshSidebarFirstPane.removeEventListener?.('transitionend', onSshSidebarTransitionEnd);
        } catch {}
      }
      observedSshSidebarFirstPane = firstPane;
      if (firstPane) {
        try {
          firstPane.addEventListener?.('transitionend', onSshSidebarTransitionEnd);
        } catch {}
      }
      if (typeof ResizeObserver !== 'undefined') {
        try {
          sshSidebarResizeObserver?.disconnect?.();
        } catch {}
        sshSidebarResizeObserver = null;
        if (firstPane) {
          try {
            sshSidebarResizeObserver = new ResizeObserver(() => scheduleTopLeftSshBadgeSync());
            sshSidebarResizeObserver.observe(firstPane);
          } catch {}
        }
      }
    }

    const targets = [firstPane, peekSurface, primaryToggle, popoverBackdrop, popoverDrawer].filter(
      Boolean
    );
    const sameTargets =
      targets.length === observedSshSidebarTargetRefs.length &&
      targets.every((el, idx) => el === observedSshSidebarTargetRefs[idx] && el.isConnected !== false);
    const nextKey = targets.map((el) => el.getAttribute?.('data-testid') || el.tagName || 'n').join('|');
    if (sameTargets && nextKey === observedSshSidebarTargetsKey && sshSidebarAttrObserver) {
      return;
    }
    observedSshSidebarTargetRefs = targets;
    observedSshSidebarTargetsKey = nextKey;

    if (typeof MutationObserver !== 'undefined') {
      try {
        sshSidebarAttrObserver?.disconnect?.();
      } catch {}
      sshSidebarAttrObserver = null;
      if (targets.length > 0) {
        try {
          sshSidebarAttrObserver = new MutationObserver(() => scheduleTopLeftSshBadgeSync());
          for (const target of targets) {
            sshSidebarAttrObserver.observe(target, {
              attributes: true,
              attributeFilter: [
                'style',
                'class',
                'aria-expanded',
                'aria-hidden',
                'data-peek-surface',
                'data-browser-occluder',
              ],
            });
          }
        } catch {}
      }
    }
  }

  function resolveEffectiveSshHostLabel() {
    const br = readInjectedWindowBridge();
    const isSshWin = Boolean(
      br?.isRemoteEndpoint ||
        (typeof window !== 'undefined' && window.sshRemote?.kind === 'ssh')
    );
    if (!isSshWin) return '';
    if (resolvedSshRemoteHost) return resolvedSshRemoteHost;
    const brLabel = String(br?.endpointLabel || '').trim();
    if (brLabel && !/^SSH(?::\d+)?$/i.test(brLabel)) return brLabel;
    const telLabel = String(telemetryStore.getState().telemetry?.endpoint?.label || '').trim();
    if (telLabel && !/^SSH(?::\d+)?$/i.test(telLabel)) return telLabel;
    return brLabel || telLabel || 'SSH';
  }

  function resolveTitlebarLeftContainer(titlebar) {
    if (!titlebar) return null;
    const rightGroup =
      titlebar.querySelector?.(':scope > div.shrink-0') || titlebar.lastElementChild;
    const firstChild = titlebar.firstElementChild;
    return firstChild && firstChild !== rightGroup && firstChild !== topbarSshSwitcher.hostEl
      ? firstChild
      : titlebar;
  }

  function syncTopLeftSshBadge(titlebarOverride = null, { skipResponsiveSync = false } = {}) {
    if (disposed) return;
    const titlebar = titlebarOverride || findHostTitlebar();
    const isDesktopTitlebar = Boolean(
      titlebar &&
        !titlebar.classList?.contains?.('titlebar-container') &&
        titlebar.getAttribute?.('data-testid') !== 'pane-title-bar'
    );
    if (isDesktopTitlebar) {
      ensureTitlebarCleanStyle();
      patchAttr(titlebar, 'data-ag-clean-titlebar', '1');
    }

    const hostName = resolveEffectiveSshHostLabel();
    if (!hostName) {
      const wasVisible =
        topbarSshSwitcher.hostEl.isConnected && !topbarSshSwitcher.hostEl.hasAttribute('hidden');
      disconnectSshSidebarObservers();
      titlebarSshCompactState = 'full';
      topbarSshSwitcher.sync({ hostName: '' });
      if (!skipResponsiveSync && capsuleHost && (wasVisible || isDesktopTitlebar)) {
        updateResponsiveLayout(
          isDesktopTitlebar && lastDockKind === 'flow' && lastDockedContainer
            ? {
                kind: 'flow',
                workbench: null,
                titlebar,
                targetContainer: lastDockedContainer,
                actionToolbar: null,
              }
            : undefined
        );
      }
      return;
    }

    ensureSshSidebarObservers();

    const leftContainer = isDesktopTitlebar ? resolveTitlebarLeftContainer(titlebar) : null;

    const res = topbarSshSwitcher.sync({
      hostName,
      leftContainer,
      compactMode: titlebarSshCompactState,
      onNeedsRecheck: () => syncTopLeftSshBadge(),
    });

    if (
      typeof window !== 'undefined' &&
      res.hasDistinctHost &&
      !/^\d+$/.test(res.cleanHost) &&
      !window.__agPrismScopeKey
    ) {
      try {
        window.__agPrismScopeKey = `ssh:${res.cleanHost}`;
      } catch {}
    }

    if (!skipResponsiveSync && capsuleHost) {
      updateResponsiveLayout();
    }
  }

  function probeWindowSshRemoteHostOnce() {
    if (sshRemoteStateProbeStarted || disposed) return;
    if (typeof window === 'undefined' || window.sshRemote?.kind !== 'ssh') return;
    if (typeof window.sshRemote?.getState !== 'function') return;
    sshRemoteStateProbeStarted = true;
    Promise.resolve()
      .then(() => window.sshRemote.getState())
      .then((st) => {
        if (disposed || !st || typeof st !== 'object') return;
        const hName = String(
          st.currentHost ||
            (Array.isArray(st.connectedHosts) && st.connectedHosts.length === 1
              ? st.connectedHosts[0]
              : '') ||
            ''
        ).trim();
        if (hName) {
          resolvedSshRemoteHost = hName;
          syncTopLeftSshBadge();
        }
      })
      .catch(() => {});
  }

  probeWindowSshRemoteHostOnce();

  const capsuleHost = document.createElement('div');
  capsuleHost.id = CAPSULE_HOST_ID;
  capsuleHost.className = 'wm-capsule-host';
  capsuleHost.setAttribute('data-dock', 'fixed');
  capsuleHost.setAttribute('data-layout', layoutMode);
  // 隔离冒泡事件，防止嵌入输入框工具栏时点击或回车误触外层编辑框聚焦或表单提交
  capsuleHost.addEventListener?.('mousedown', (e) => e.stopPropagation?.());
  capsuleHost.addEventListener?.('click', (e) => e.stopPropagation?.());
  capsuleHost.addEventListener?.('keydown', (e) => {
    if (e?.key !== 'Escape') {
      e.stopPropagation?.();
    }
  });
  const capsuleShadow = capsuleHost.attachShadow({ mode: 'open' });
  attachShadowStyles(capsuleShadow, stylesCss, { slimCapsule: true });

  // 左侧无边框多会话实时触发按钮（固定预占宽度，不随运行数跳动）
  const multiDot = h('span', { className: 'wm-multi-dot' });
  const multiLabel = h('span', { className: 'wm-multi-label', text: t('capsule.multiZero') });
  const multiBtn = h(
    'button',
    {
      type: 'button',
      className: 'wm-multi-btn',
      'aria-label': t('capsule.ariaMulti'),
      'aria-expanded': 'false',
      onClick: (e) => {
        e.stopPropagation();
        if (multiOpen && multiPinned) {
          setMultiOpen(false);
        } else {
          setMultiOpen(true, { pinned: true });
        }
      },
      onContextmenu: (e) => {
        e.preventDefault();
        e.stopPropagation();
        void fetchTelemetry({ force: true });
      },
      onMouseenter: (e) => {
        recordPointerCoords(e);
        if (multiLeaveTimer) {
          clearTimeout(multiLeaveTimer);
          multiLeaveTimer = null;
        }
        if (!popoverOpen && !multiPinned) {
          setMultiOpen(true, { pinned: false });
        }
      },
      onMouseleave: (e) => {
        recordPointerCoords(e);
        if (!multiPinned) {
          scheduleMultiHoverClose();
        }
      },
    },
    [multiDot, multiLabel]
  );

  // 构建可复用的预占胶囊槽位节点（由 CapsuleBarWidget 共享创建，支持 1..5 项动态槽位）
  const capsuleSlots = [
    createCapsuleSlotNode(0, 'tps'),
    createCapsuleSlotNode(1, 'ttft'),
    createCapsuleSlotNode(2, 'context'),
    createCapsuleSlotNode(3, 'none'),
    createCapsuleSlotNode(4, 'none'),
  ];
  const capsuleSeps = [
    h('span', { className: 'wm-sep wm-sep-speed', 'data-sep-for-rank': '2' }),
    h('span', { className: 'wm-sep wm-sep-quota', 'data-sep-for-rank': '3' }),
    h('span', { className: 'wm-sep', 'data-sep-for-rank': '', hidden: true }),
    h('span', { className: 'wm-sep', 'data-sep-for-rank': '', hidden: true }),
  ];
  let lastSlotCount = 3;
  let lastShowMulti = true;
  let lastShowUpdate = false;
  let isTopbarUpdating = false;

  const updateDot = h('span', { className: 'wm-update-dot', hidden: true });
  const topbarUpdateIcon = createSvgIcon('arrow-down', { size: 10 });
  const topbarUpdateLabel = h('span', {
    className: 'wm-update-label',
    text: t('capsule.newVersion'),
  });
  const topbarUpdateBtn = h(
    'button',
    {
      type: 'button',
      className: 'wm-update-btn',
      hidden: true,
      'aria-label': t('capsule.ariaUpdateTitle'),
      title: t('capsule.ariaUpdateTitle'),
      onClick: async (e) => {
        e.stopPropagation();
        if (isTopbarUpdating) return;
        isTopbarUpdating = true;
        patchClasses(topbarUpdateBtn, { 'is-updating': true });
        patchSvgIcon(topbarUpdateIcon, 'refresh');
        patchText(topbarUpdateLabel, t('capsule.updating'));
        patchAttr(topbarUpdateBtn, 'disabled', true);
        try {
          const res = await triggerPluginUpdate();
          if (!res?.ok) {
            uiStore.setState({ activeView: 'settings' });
            setPopoverOpen(true);
          }
        } catch {
          uiStore.setState({ activeView: 'settings' });
          setPopoverOpen(true);
        } finally {
          isTopbarUpdating = false;
          patchClasses(topbarUpdateBtn, { 'is-updating': false });
          patchSvgIcon(topbarUpdateIcon, 'arrow-down');
          patchAttr(topbarUpdateBtn, 'disabled', false);
          const cs = telemetryStore.getState().telemetry?.cloudStatus;
          patchText(
            topbarUpdateLabel,
            cs?.latestPluginVersion ? `v${cs.latestPluginVersion}` : t('capsule.newVersion')
          );
        }
      },
      onMouseenter: (e) => {
        recordPointerCoords(e);
        if (hoverLeaveTimer) {
          clearTimeout(hoverLeaveTimer);
          hoverLeaveTimer = null;
        }
        if (!popoverOpen && !multiPinned) {
          if (multiOpen) {
            setMultiOpen(false);
          }
          setTooltipOpen(true);
        }
      },
      onMouseleave: (e) => {
        recordPointerCoords(e);
        if (hoverLeaveTimer) {
          clearTimeout(hoverLeaveTimer);
        }
        hoverLeaveTimer = setTimeout(() => {
          hoverLeaveTimer = null;
          if (disposed || popoverOpen) return;
          let nativeHover = false;
          try {
            nativeHover = Boolean(
              capsuleBtn.matches?.(':hover') || topbarUpdateBtn.matches?.(':hover')
            );
          } catch {
            nativeHover = false;
          }
          if (nativeHover || isPointerStillInCapsule()) {
            return;
          }
          setTooltipOpen(false);
        }, 40);
      },
    },
    [topbarUpdateIcon, topbarUpdateLabel]
  );

  const capsuleBtn = h(
    'button',
    {
      type: 'button',
      className: 'wm-capsule-btn',
      'aria-label': t('capsule.ariaMonitor'),
      'aria-expanded': 'false',
      onClick: (e) => {
        e.stopPropagation();
        setTooltipOpen(false);
        if (multiOpen && !multiPinned) {
          setMultiOpen(false);
        }
        if (openSidebarExtension(capsuleHost)) {
          if (popoverOpen) {
            setPopoverOpen(false);
          }
          return;
        }
        setPopoverOpen(!popoverOpen);
      },
      onContextmenu: (e) => {
        e.preventDefault();
        e.stopPropagation();
        void fetchTelemetry({ force: true });
      },
      onMouseenter: (e) => {
        recordPointerCoords(e);
        if (hoverLeaveTimer) {
          clearTimeout(hoverLeaveTimer);
          hoverLeaveTimer = null;
        }
        if (!popoverOpen && !multiPinned) {
          if (multiOpen) {
            setMultiOpen(false);
          }
          setTooltipOpen(true);
        }
      },
      onMouseleave: (e) => {
        recordPointerCoords(e);
        if (hoverLeaveTimer) {
          clearTimeout(hoverLeaveTimer);
        }
        hoverLeaveTimer = setTimeout(() => {
          hoverLeaveTimer = null;
          if (disposed || popoverOpen) return;
          let nativeHover = false;
          try {
            nativeHover = Boolean(
              capsuleBtn.matches?.(':hover') || topbarUpdateBtn.matches?.(':hover')
            );
          } catch {
            nativeHover = false;
          }
          if (nativeHover || isPointerStillInCapsule()) {
            return;
          }
          setTooltipOpen(false);
        }, 40);
      },
    },
    [
      capsuleSlots[0].el,
      capsuleSeps[0],
      capsuleSlots[1].el,
      capsuleSeps[1],
      capsuleSlots[2].el,
      capsuleSeps[2],
      capsuleSlots[3].el,
      capsuleSeps[3],
      capsuleSlots[4].el,
      updateDot,
    ]
  );
  const swarmBtn = h(
    'button',
    {
      type: 'button',
      className: 'wm-swarm-btn',
      'aria-label': t('capsule.ariaSwarm'),
      title: t('capsule.ariaSwarm'),
      onClick: (e) => {
        e.stopPropagation();
        setTooltipOpen(false);
        if (multiOpen && !multiPinned) {
          setMultiOpen(false);
        }
        if (popoverOpen) {
          setPopoverOpen(false);
        }
        openSidebarExtension(capsuleHost, SWARM_SIDEBAR_LABEL_RE);
      },
    },
    [createSvgIcon('swarm', { size: 14 })]
  );

  capsuleShadow.appendChild(multiBtn);
  capsuleShadow.appendChild(capsuleBtn);
  capsuleShadow.appendChild(topbarUpdateBtn);
  capsuleShadow.appendChild(swarmBtn);

  // --- 2. 创建 Body 顶层浮层 Portal Shadow Host ---
  const portalHost = document.createElement('div');
  portalHost.id = PORTAL_HOST_ID;
  portalHost.className = 'wm-portal-host';
  const portalShadow = portalHost.attachShadow({ mode: 'open' });
  let portalStylesAttached = false;
  if (
    stylesCss &&
    typeof CSSStyleSheet === 'function' &&
    Array.isArray(portalShadow.adoptedStyleSheets)
  ) {
    attachShadowStyles(portalShadow, stylesCss, { slimCapsule: false });
    portalStylesAttached = true;
  }
  function ensurePortalStyles() {
    if (portalStylesAttached) return;
    portalStylesAttached = true;
    attachShadowStyles(portalShadow, stylesCss, { slimCapsule: false });
  }

  const initialSettings = telemetryStore.getState().telemetry?.settings;

  // 悬停全景概览浮层（完全解耦至 widgetRegistry，由 hoverModules 动态驱动 0..4 个独立组件，零硬编码）
  const hoverUpdateVerText = h('span', { text: t('capsule.hoverNewVerGeneric') });
  const hoverUpdateHintText = h('span', {
    className: 'wm-hover-update-hint',
    text: t('capsule.hoverUpdateHintTopbarGeneric'),
  });
  const hoverUpdateBar = h(
    'div',
    {
      className: 'wm-hover-update-bar',
      hidden: true,
    },
    [
      h('span', { className: 'wm-hover-update-left' }, [
        createSvgIcon('arrow-down', { size: 11 }),
        hoverUpdateVerText,
      ]),
      hoverUpdateHintText,
    ]
  );

  const hoverWidgetsContainer = h('div', { className: 'wm-hover-widgets' });
  let hoverWidgetHost = null;
  function ensureHoverWidgetHost() {
    if (hoverWidgetHost) return hoverWidgetHost;
    hoverWidgetHost = createDynamicWidgetHost({
      containerEl: hoverWidgetsContainer,
      mode: 'hover',
      isVisibleFn: () => Boolean(tooltipOpen && !disposed),
      initialModuleKeys: DEFAULT_CLIENT_HOVER_MODULES,
      getCtxAgentId: () =>
        resolveOverlayCtxInspectorAgentId(
          telemetryStore.getState().telemetry,
          uiStore.getState().ctxInspectorAgentId
        ),
    });
    return hoverWidgetHost;
  }

  const hoverTipEl = h(
    'div',
    {
      className: 'wm-hover-tip',
      hidden: true,
    },
    [hoverUpdateBar, hoverWidgetsContainer]
  );

  // 左侧多会话实时看板浮层（受控复用 LiveActivityWidget，按需懒挂载，消除冷启动 DOM 开销）
  const multiPinBadge = h('span', {
    className: 'wm-pin-badge',
    hidden: true,
    text: t('multi.pinned'),
  });
  const multiRunningMetaEl = h('span', {
    className: 'panel-meta text-mono',
    text: t('multi.loading'),
  });
  const multiEmptyTextEl = h('span', { text: t('multi.empty') });
  const multiEmptyEl = h('div', { className: 'wm-multi-empty' }, [
    h('span', { className: 'wm-multi-empty-left' }, [
      h('span', { className: 'wm-idle-dot' }),
      multiEmptyTextEl,
    ]),
  ]);
  let multiRunningWidget = null;
  const multiRunningSlotEl = h('div', { className: 'wm-multi-list-slot' });

  const multiTitleTextEl = h('span', { text: t('multi.title') });
  const multiHeaderEl = h('div', { className: 'panel-header wm-multi-header' }, [
    h('span', { className: 'panel-title' }, [
      createSvgIcon('pulse', { size: 13 }),
      multiTitleTextEl,
      multiPinBadge,
    ]),
    multiRunningMetaEl,
  ]);

  const multiPanelEl = h(
    'div',
    {
      className: 'wm-multi-panel',
      role: 'dialog',
      'aria-label': t('multi.ariaDialog'),
      hidden: true,
      onMouseenter: (e) => {
        recordPointerCoords(e);
        if (multiLeaveTimer) {
          clearTimeout(multiLeaveTimer);
          multiLeaveTimer = null;
        }
      },
      onMouseleave: (e) => {
        recordPointerCoords(e);
        if (!multiPinned) {
          scheduleMultiHoverClose();
        }
      },
    },
    [multiHeaderEl, multiEmptyEl, multiRunningSlotEl]
  );

  function ensureMultiRunningWidget() {
    if (multiRunningWidget) return multiRunningWidget;
    multiRunningWidget = LiveActivityWidget({
      defaultExpandRunningSubs: true,
      showSessionExtras: true,
      isVisibleFn: () => Boolean(multiOpen && !document.hidden && !disposed),
      onSelectSession: inspectSessionInMonitor,
      onLayoutChange: () => {
        if (multiOpen) {
          patchClasses(multiPanelEl, { 'is-instant': true });
          positionFloatingElements();
        }
      },
    });
    multiRunningSlotEl.appendChild(multiRunningWidget.el);
    return multiRunningWidget;
  }

  // 完整四标签悬浮容器（首次打开主弹窗时按需懒挂载 App，彻底消除宿主窗口冷启动开销）
  uiStore.setState({ monitorVisible: false });
  let appInstance = null;

  const popoverEl = h(
    'div',
    {
      className: 'wm-popover-panel',
      role: 'dialog',
      'aria-label': t('capsule.ariaMonitor'),
      hidden: true,
    },
    []
  );

  function ensureAppMounted() {
    if (!appInstance) {
      appInstance = App();
      popoverEl.appendChild(appInstance.el);
    }
    return appInstance;
  }

  const turnSummaryHosts = new Map();
  const turnSummaryExpandedState = new Map();
  let turnSummaryExpandedVersion = 0;
  let isSyncingTurnSummaries = false;
  let lastPortalAppearanceSig = '';

  // --- 2.5 Main Session Prompt Cache Expiry Overlay Glow & Composer Alert ---
  const cacheAlertTitleEl = h('div', { className: 'wm-cache-alert-title', text: '' });
  const cacheAlertMetaEl = h('div', { className: 'wm-cache-alert-meta text-mono', text: '' });
  const cacheAlertCopyTextEl = h('span', { text: t('promptCache.copyCompactBtn') });
  let activeCacheAlertCycleKey = '';
  let cacheAlertCopyTimer = null;
  let cacheTickTimer = null;
  const dismissedCacheAlertCycles = new Set();

  function rememberDismissedCacheCycle(cycleKey) {
    if (!cycleKey) return;
    if (dismissedCacheAlertCycles.has(cycleKey)) dismissedCacheAlertCycles.delete(cycleKey);
    dismissedCacheAlertCycles.add(cycleKey);
    while (dismissedCacheAlertCycles.size > 32) {
      const oldest = dismissedCacheAlertCycles.values().next().value;
      if (!oldest) break;
      dismissedCacheAlertCycles.delete(oldest);
    }
  }

  function stopCacheTickTimer() {
    if (cacheTickTimer) {
      clearInterval(cacheTickTimer);
      cacheTickTimer = null;
    }
  }

  function hideCacheAlertToast({ markDismissed = false } = {}) {
    if (markDismissed && activeCacheAlertCycleKey) {
      rememberDismissedCacheCycle(activeCacheAlertCycleKey);
    }
    activeCacheAlertCycleKey = '';
    if (cacheAlertCopyTimer) {
      clearTimeout(cacheAlertCopyTimer);
      cacheAlertCopyTimer = null;
    }
    patchText(cacheAlertCopyTextEl, t('promptCache.copyCompactBtn'));
    patchAttr(cacheAlertGlowEl, 'hidden', true);
    patchAttr(cacheAlertToastEl, 'hidden', true);
  }

  const cacheAlertCopyBtn = h(
    'button',
    {
      type: 'button',
      className: 'wm-cache-alert-copy-btn',
      onClick: async (e) => {
        e?.stopPropagation?.();
        const ok = await copyPlainTextToClipboard('/compact');
        if (disposed) return;
        if (ok) {
          patchText(cacheAlertCopyTextEl, t('promptCache.copiedCompactBtn'));
          if (cacheAlertCopyTimer) clearTimeout(cacheAlertCopyTimer);
          cacheAlertCopyTimer = setTimeout(() => {
            cacheAlertCopyTimer = null;
            if (!disposed) patchText(cacheAlertCopyTextEl, t('promptCache.copyCompactBtn'));
          }, 1800);
        }
      },
    },
    [createSvgIcon('copy', { size: 11 }), cacheAlertCopyTextEl]
  );
  const cacheAlertCloseBtn = h(
    'button',
    {
      type: 'button',
      className: 'wm-cache-alert-close-btn',
      'aria-label': t('promptCache.dismissAlert'),
      title: t('promptCache.dismissAlert'),
      onClick: (e) => {
        e?.stopPropagation?.();
        hideCacheAlertToast({ markDismissed: true });
      },
    },
    [createSvgIcon('close', { size: 11 })]
  );
  const cacheAlertGlowEl = h('div', {
    className: 'wm-cache-alert-glow',
    'aria-hidden': 'true',
    hidden: true,
  });
  const cacheAlertToastEl = h(
    'div',
    {
      className: 'wm-cache-alert-toast',
      role: 'status',
      'aria-live': 'polite',
      hidden: true,
    },
    [
      createSvgIcon('warning', { size: 14, className: 'wm-cache-alert-icon' }),
      h('div', { className: 'wm-cache-alert-body' }, [cacheAlertTitleEl, cacheAlertMetaEl]),
      h('div', { className: 'wm-cache-alert-actions' }, [cacheAlertCopyBtn, cacheAlertCloseBtn]),
    ]
  );

  function positionCacheAlertElements() {
    if (disposed || cacheAlertToastEl.hasAttribute('hidden')) return;
    const vh = Number(typeof window !== 'undefined' ? window.innerHeight || 800 : 800);
    const { paneRect, composerRect } = resolveHostChatAlertGeometry(capsuleHost, portalHost);

    if (cacheAlertGlowEl.style) {
      cacheAlertGlowEl.style.left = `${paneRect.left}px`;
      cacheAlertGlowEl.style.top = `${paneRect.top}px`;
      cacheAlertGlowEl.style.width = `${paneRect.width}px`;
      cacheAlertGlowEl.style.height = `${paneRect.height}px`;
    }

    if (cacheAlertToastEl.style) {
      const availW = Math.max(240, paneRect.width - 24);
      const maxBarW = composerRect
        ? Math.max(260, Math.min(composerRect.width, availW, 520))
        : Math.min(availW, 460);
      const rawCenterX = composerRect
        ? composerRect.left + composerRect.width / 2
        : paneRect.left + paneRect.width / 2;
      const halfMin = Math.min(maxBarW / 2, availW / 2);
      const clampedCenterX = Math.max(
        paneRect.left + 12 + halfMin,
        Math.min(paneRect.right - 12 - halfMin, rawCenterX)
      );
      const bottomPx = composerRect
        ? Math.max(18, Math.min(vh - paneRect.top - 72, Math.round(vh - composerRect.top + 10)))
        : 24;
      cacheAlertToastEl.style.left = `${Math.round(clampedCenterX)}px`;
      cacheAlertToastEl.style.bottom = `${bottomPx}px`;
      cacheAlertToastEl.style.maxWidth = `${Math.round(maxBarW)}px`;
    }
  }

  function syncOverlayPromptCacheAlert(telemetry) {
    const promptCache = telemetry?.activeConversation?.promptCache || null;
    const settings = telemetry?.settings || null;
    const ev = evaluatePromptCacheStatus(promptCache, settings);
    const overlayAlertEnabled = normalizePromptCacheOverlayAlert(settings?.promptCacheOverlayAlert);

    const needLiveTick =
      ev.enabled &&
      !document.hidden &&
      (ev.state === 'warm' || ev.state === 'expiring');
    if (needLiveTick && !cacheTickTimer) {
      cacheTickTimer = setInterval(() => {
        if (disposed || document.hidden) {
          stopCacheTickTimer();
          return;
        }
        renderCapsuleTelemetry();
      }, 1000);
    } else if (!needLiveTick) {
      stopCacheTickTimer();
    }

    if (!ev.enabled || !overlayAlertEnabled || !ev.cycleKey) {
      hideCacheAlertToast();
      return;
    }

    const canKeepVisibleExpired =
      ev.state === 'expired' &&
      activeCacheAlertCycleKey === ev.cycleKey &&
      !dismissedCacheAlertCycles.has(ev.cycleKey);
    const shouldShowExpiring =
      ev.shouldAlert && !dismissedCacheAlertCycles.has(ev.cycleKey);

    if (!shouldShowExpiring && !canKeepVisibleExpired) {
      hideCacheAlertToast();
      return;
    }

    activeCacheAlertCycleKey = ev.cycleKey;
    const titleText =
      ev.state === 'expired'
        ? t('promptCache.alertExpiredTitle')
        : t('promptCache.alertExpiringTitle', {
            time: formatPromptCacheCountdown(ev.remainingSec),
          });
    const metaText = t('promptCache.alertMeta', {
      model: ev.modelLabel || ev.modelFamily || t('fmt.unknownModel'),
      ctx: formatPromptCacheContextSummary(ev.contextPct, ev.contextTokens),
    });
    patchText(cacheAlertTitleEl, titleText);
    patchText(cacheAlertMetaEl, metaText);
    patchClasses(cacheAlertGlowEl, {
      'is-expired': ev.state === 'expired',
    });
    patchClasses(cacheAlertToastEl, {
      'is-expired': ev.state === 'expired',
    });
    patchAttr(cacheAlertGlowEl, 'hidden', false);
    patchAttr(cacheAlertToastEl, 'hidden', false);
    positionCacheAlertElements();
  }

  function syncPortalAppearance(settings) {
    const colorScheme = detectHostColorScheme(portalHost);
    const scaleKey = normalizeClientFontScale(settings?.fontScale);
    const isModernUi = resolveSettingsModernUi(settings);
    const nextSig = `${colorScheme}|${scaleKey}|${isModernUi ? 1 : 0}|${turnSummaryHosts.size}|${settings?.themeAccent || ''}|${settings?.prismPalette || ''}|${settings?.prismLightPreset || ''}|${settings?.prismAccentTone || ''}|${settings?.prismCornerStyle || ''}|${settings?.prismCodeFont || ''}|${settings?.prismMotionLevel || ''}|${settings?.prismCodeLigatures ? 1 : 0}`;
    if (
      nextSig === lastPortalAppearanceSig &&
      portalHost.getAttribute?.('data-color-scheme') === colorScheme &&
      capsuleHost.getAttribute?.('data-color-scheme') === colorScheme
    ) {
      return;
    }
    lastPortalAppearanceSig = nextSig;
    applyAppearanceToRoot(capsuleHost, settings, { includeFontScale: false, colorScheme });
    applyAppearanceToRoot(portalHost, settings, { includeFontScale: true, colorScheme });
    for (const entry of turnSummaryHosts.values()) {
      applyAppearanceToRoot(entry.host, settings, { includeFontScale: true, colorScheme });
    }
    for (const el of [popoverEl, hoverTipEl, multiPanelEl, cacheAlertGlowEl, cacheAlertToastEl]) {
      if (el.getAttribute?.('data-font-scale') !== scaleKey) {
        el.setAttribute?.('data-font-scale', scaleKey);
      }
      if (el.getAttribute?.('data-color-scheme') !== colorScheme) {
        el.setAttribute?.('data-color-scheme', colorScheme);
      }
      if (isModernUi) {
        if (el.getAttribute?.('data-modern-ui') !== 'true') {
          el.setAttribute?.('data-modern-ui', 'true');
        }
      } else if (el.hasAttribute?.('data-modern-ui')) {
        el.removeAttribute?.('data-modern-ui');
      }
    }
  }

  portalShadow.appendChild(cacheAlertGlowEl);
  portalShadow.appendChild(multiPanelEl);
  portalShadow.appendChild(hoverTipEl);
  portalShadow.appendChild(popoverEl);
  portalShadow.appendChild(cacheAlertToastEl);
  syncPortalAppearance(initialSettings);
  (document.body || document.documentElement).appendChild(portalHost);

  // --- 3. 几何测量、IDE 主题桥接、顶栏停靠与防溢出定位 ---
  let patchedActionToolbar = null;
  let patchedActionToolbarPrevMargin = '';
  let observedWorkbench = null;
  let themeObserver = null;
  const mirroredThemeVars = new Map();
  let mirroredThemeVarsVersion = 0;

  function restorePatchedActionToolbar() {
    if (!patchedActionToolbar) return;
    try {
      if (patchedActionToolbar.style) {
        patchedActionToolbar.style.marginLeft = patchedActionToolbarPrevMargin;
      }
    } catch {
      // 忽略还原宿主工具栏边距异常
    }
    patchedActionToolbar = null;
    patchedActionToolbarPrevMargin = '';
  }

  function syncWorkbenchThemeVars() {
    if (disposed) return null;
    try {
      if (
        typeof document === 'undefined' ||
        typeof document.querySelector !== 'function' ||
        typeof window.getComputedStyle !== 'function'
      ) {
        return null;
      }
      const workbenchEl = document.querySelector('.monaco-workbench');
      const rootCs = document.documentElement
        ? window.getComputedStyle(document.documentElement)
        : null;
      const bodyCs = document.body ? window.getComputedStyle(document.body) : null;
      const nativeRootBg = String(
        rootCs?.getPropertyValue?.('--background') ||
          bodyCs?.getPropertyValue?.('--background') ||
          ''
      ).trim();
      if (nativeRootBg) {
        if (mirroredThemeVars.size > 0) {
          for (const k of mirroredThemeVars.keys()) {
            portalHost.style.removeProperty?.(k);
            capsuleHost.style.removeProperty?.(k);
            for (const entry of turnSummaryHosts.values()) {
              entry.host.style.removeProperty?.(k);
            }
          }
          mirroredThemeVars.clear();
          mirroredThemeVarsVersion += 1;
        }
        return workbenchEl || document.documentElement || null;
      }

      const themeSourceEl = workbenchEl || document.documentElement || document.body;
      if (!themeSourceEl) return null;
      const wbCs = window.getComputedStyle(themeSourceEl);
      const pick = (...names) => {
        for (const name of names) {
          const val = String(wbCs?.getPropertyValue?.(name) || '').trim();
          if (val) return val;
        }
        return '';
      };

      const nextVars = [
        [
          '--background',
          pick('--vscode-sideBar-background', '--vscode-editor-background', '--vscode-panel-background'),
        ],
        [
          '--card',
          pick(
            '--vscode-editorWidget-background',
            '--vscode-sideBar-background',
            '--vscode-editor-background'
          ),
        ],
        ['--foreground', pick('--vscode-foreground', '--vscode-editor-foreground')],
        [
          '--muted-foreground',
          pick('--vscode-descriptionForeground', '--vscode-sideBarTitle-foreground'),
        ],
        [
          '--border',
          pick(
            '--vscode-widget-border',
            '--vscode-panel-border',
            '--vscode-commandCenter-border',
            '--vscode-contrastBorder'
          ),
        ],
        [
          '--primary',
          pick('--vscode-textLink-foreground', '--vscode-button-background', '--vscode-focusBorder'),
        ],
        ['--destructive', pick('--vscode-errorForeground', '--vscode-editorError-foreground')],
      ];

      for (const [cssVar, val] of nextVars) {
        const prevVal = mirroredThemeVars.get(cssVar) || '';
        if (val) {
          if (prevVal !== val) {
            portalHost.style.setProperty?.(cssVar, val);
            capsuleHost.style.setProperty?.(cssVar, val);
            for (const entry of turnSummaryHosts.values()) {
              entry.host.style.setProperty?.(cssVar, val);
            }
            mirroredThemeVars.set(cssVar, val);
            mirroredThemeVarsVersion += 1;
          }
        } else if (prevVal) {
          if (typeof portalHost.style.removeProperty === 'function') {
            portalHost.style.removeProperty(cssVar);
          } else {
            portalHost.style.setProperty?.(cssVar, '');
          }
          if (typeof capsuleHost.style.removeProperty === 'function') {
            capsuleHost.style.removeProperty(cssVar);
          } else {
            capsuleHost.style.setProperty?.(cssVar, '');
          }
          for (const entry of turnSummaryHosts.values()) {
            if (typeof entry.host.style.removeProperty === 'function') {
              entry.host.style.removeProperty(cssVar);
            } else {
              entry.host.style.setProperty?.(cssVar, '');
            }
          }
          mirroredThemeVars.delete(cssVar);
          mirroredThemeVarsVersion += 1;
        }
      }
      return themeSourceEl;
    } catch {
      return null;
    }
  }

  function ensureWorkbenchThemeObserved() {
    const wb = syncWorkbenchThemeVars();
    syncPortalAppearance(telemetryStore.getState().telemetry?.settings);
    if (wb && wb !== observedWorkbench && themeObserver) {
      observedWorkbench = wb;
      try {
        themeObserver.observe(wb, { attributes: true, attributeFilter: ['class', 'style'] });
      } catch {
        // 忽略工作台属性观察异常
      }
    }
  }

  let lastTurnSyncContainer = null;
  let lastTurnSyncCascadeId = '';
  let lastTurnSyncSummariesRef = null;
  let lastTurnSyncAppearanceSig = '';
  let lastTurnSyncExpandedVersion = -1;
  let lastTurnSyncRespCount = -1;
  let lastTurnSyncLastRespEl = null;
  let pinBottomRaf = 0;

  function resetTurnSyncCache() {
    lastTurnSyncContainer = null;
    lastTurnSyncCascadeId = '';
    lastTurnSyncSummariesRef = null;
    lastTurnSyncAppearanceSig = '';
    lastTurnSyncExpandedVersion = -1;
    lastTurnSyncRespCount = -1;
    lastTurnSyncLastRespEl = null;
  }

  function clearAllTurnSummaryHosts() {
    resetTurnSyncCache();
    isSyncingTurnSummaries = true;
    try {
      for (const entry of turnSummaryHosts.values()) {
        try {
          entry.widget?.refs?.destroy?.();
        } catch {}
        try {
          entry.host?.remove?.();
        } catch {}
      }
      turnSummaryHosts.clear();
      if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        for (const stray of document.querySelectorAll(`.${TURN_SUMMARY_HOST_CLASS}`)) {
          try {
            stray.remove?.();
          } catch {}
        }
      }
    } finally {
      isSyncingTurnSummaries = false;
    }
  }

  let lastTurnSummaryCascadeId = '';

  function buildTurnSummaryAppearanceSig(settings, colorScheme) {
    return `${colorScheme}|${mirroredThemeVarsVersion}|${settings?.themeAccent || ''}|${settings?.fontScale || ''}|${settings?.uiStyle || ''}|${settings?.prismPalette || ''}|${settings?.prismLightPreset || ''}|${settings?.prismAccentTone || ''}|${settings?.prismCornerStyle || ''}|${settings?.prismCodeFont || ''}|${settings?.prismMotionLevel || ''}|${settings?.prismCodeLigatures ? 1 : 0}`;
  }

  function syncTurnSummaryHostAppearance(host, settings, colorScheme = '') {
    applyAppearanceToRoot(host, settings, { includeFontScale: true, colorScheme });
    for (const [cssVar, val] of mirroredThemeVars.entries()) {
      if (host.style.getPropertyValue?.(cssVar) !== val) {
        host.style.setProperty?.(cssVar, val);
      }
    }
  }

  function findChatScrollContainer(startEl) {
    if (!startEl) return null;
    const docRoot = typeof document !== 'undefined' ? document.documentElement : null;
    let node = startEl;
    while (node && node !== docRoot) {
      const sh = Number(node.scrollHeight || 0);
      const ch = Number(node.clientHeight || 0);
      if (sh > ch + 4) {
        let ovY = '';
        try {
          const cs =
            typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
              ? window.getComputedStyle(node)
              : null;
          ovY = String(cs?.overflowY || node.style?.overflowY || '').toLowerCase();
        } catch {
          ovY = String(node.style?.overflowY || '').toLowerCase();
        }
        if (!ovY || ovY === 'auto' || ovY === 'scroll' || ovY === 'overlay') {
          return node;
        }
      }
      node = node.parentElement || node.parentNode || null;
    }
    return null;
  }

  const overlayPerfStats = {
    pollCount: 0,
    lastRenderMs: 0,
    maxRenderMs: 0,
    totalRenderMs: 0,
    turnSummarySyncCount: 0,
    turnSummaryMaxMs: 0,
  };

  let turnSummaryRafId = 0;
  function scheduleChatTurnSummaries() {
    if (disposed) return;
    const raf =
      (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame.bind(window)
        : null) || (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null);
    if (!raf) {
      syncChatTurnSummaries();
      return;
    }
    if (turnSummaryRafId) return;
    turnSummaryRafId = raf(() => {
      turnSummaryRafId = 0;
      if (!disposed) syncChatTurnSummaries();
    });
  }

  function syncChatTurnSummaries() {
    if (disposed) return;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    try {
    const telemetry = telemetryStore.getState().telemetry;
    const settings = telemetry?.settings;
    const mountMode = normalizeClientWindowMountMode(
      settings?.windowMountMode ?? readInjectedWindowBridge()?.mountMode,
      settings?.enableWindowOverlay
    );
    if (
      settings?.enableChatTurnSummary === false ||
      settings?.enableWindowOverlay === false ||
      mountMode === 'sidebar'
    ) {
      if (turnSummaryHosts.size > 0) {
        clearAllTurnSummaryHosts();
      }
      return;
    }

    const activeConv = telemetry?.activeConversation;
    const cascadeId = String(activeConv?.cascadeId || '').trim();
    const summaries = Array.isArray(activeConv?.turnSummaries) ? activeConv.turnSummaries : [];
    if (!cascadeId || summaries.length === 0) {
      if (turnSummaryHosts.size > 0) {
        clearAllTurnSummaryHosts();
      }
      return;
    }

    const container = findActiveConversationContainer(cascadeId);
    if (!container) {
      if (turnSummaryHosts.size > 0) {
        clearAllTurnSummaryHosts();
      }
      return;
    }

    const batchColorScheme =
      portalHost.getAttribute?.('data-color-scheme') ||
      capsuleHost.getAttribute?.('data-color-scheme') ||
      '';
    const nextAppearanceSig = buildTurnSummaryAppearanceSig(settings, batchColorScheme);

    const respNodes = container.querySelectorAll?.('[data-testid="agent-response"]') || [];
    const respCount = respNodes.length;
    const lastRespEl = respCount > 0 ? respNodes[respCount - 1] : null;
    if (
      container === lastTurnSyncContainer &&
      cascadeId === lastTurnSyncCascadeId &&
      summaries === lastTurnSyncSummariesRef &&
      nextAppearanceSig === lastTurnSyncAppearanceSig &&
      turnSummaryExpandedVersion === lastTurnSyncExpandedVersion &&
      respCount === lastTurnSyncRespCount &&
      lastRespEl === lastTurnSyncLastRespEl
    ) {
      let hostsIntact = true;
      for (const entry of turnSummaryHosts.values()) {
        if (
          !entry.host.isConnected ||
          !isImmediatelyBeforeNode(entry.agentResponseEl, entry.host)
        ) {
          hostsIntact = false;
          break;
        }
      }
      if (hostsIntact) {
        return;
      }
    }

    const domTurns = collectChatDomTurns(container);
    const matched = matchDomTurnsToSummaries(domTurns, summaries);
    const desired = new Map();
    for (const item of matched) {
      if (!shouldRenderTurnSummary(item.summary)) continue;
      const turnIdx = item.summary.turnIndex ?? item.summary.rootTurnIndex ?? item.summaryIndex;
      const turnKey = `${cascadeId}:${turnIdx}`;
      desired.set(turnKey, {
        agentResponseEl: item.domTurn.agentResponseEl,
        summary: item.summary,
      });
    }

    const desiredEntries = Array.from(desired.entries());
    const lastDesiredEntry = desiredEntries[desiredEntries.length - 1] || null;
    const lastExisting = lastDesiredEntry ? turnSummaryHosts.get(lastDesiredEntry[0]) : null;
    const willInsertLatest = Boolean(
      lastDesiredEntry &&
        (!lastExisting ||
          !lastExisting.host.isConnected ||
          lastExisting.agentResponseEl !== lastDesiredEntry[1].agentResponseEl)
    );
    const scroller = willInsertLatest
      ? findChatScrollContainer(lastDesiredEntry[1].agentResponseEl || container)
      : null;
    const distFromBottomBefore = scroller
      ? Math.max(
          0,
          Number(scroller.scrollHeight || 0) -
            Number(scroller.clientHeight || 0) -
            Number(scroller.scrollTop || 0)
        )
      : Infinity;
    const wasNearBottom = Boolean(scroller && distFromBottomBefore <= 120);
    let insertedLatestTurnHost = false;
    let hostsMutated = lastTurnSummaryCascadeId !== cascadeId;
    lastTurnSummaryCascadeId = cascadeId;

    isSyncingTurnSummaries = true;
    try {
      for (const [key, entry] of turnSummaryHosts.entries()) {
        const next = desired.get(key);
        if (!next || next.agentResponseEl !== entry.agentResponseEl) {
          hostsMutated = true;
          try {
            entry.widget?.refs?.destroy?.();
          } catch {}
          try {
            entry.host?.remove?.();
          } catch {}
          turnSummaryHosts.delete(key);
        }
      }

      for (let idx = 0; idx < desiredEntries.length; idx += 1) {
        const [turnKey, { agentResponseEl, summary }] = desiredEntries[idx];
        const parent = agentResponseEl?.parentElement || agentResponseEl?.parentNode;
        if (!parent) continue;
        const isLatestEntry = Boolean(summary?.isLatestTurn || idx === desiredEntries.length - 1);
        const expanded = turnSummaryExpandedState.has(turnKey)
          ? Boolean(turnSummaryExpandedState.get(turnKey))
          : resolveDefaultTurnSummaryExpanded(summary);
        const existing = turnSummaryHosts.get(turnKey);
        if (existing) {
          if (!existing.host.isConnected || !isImmediatelyBeforeNode(agentResponseEl, existing.host)) {
            hostsMutated = true;
            if (!existing.host.isConnected && isLatestEntry) {
              insertedLatestTurnHost = true;
            }
            parent.insertBefore(existing.host, agentResponseEl.nextSibling || null);
          }
          if (existing.appearanceSig !== nextAppearanceSig) {
            syncTurnSummaryHostAppearance(existing.host, settings, batchColorScheme);
            existing.appearanceSig = nextAppearanceSig;
          }
          if (existing.lastSummaryRef !== summary || existing.lastExpanded !== expanded) {
            existing.widget.refs.update({ summary, expanded });
            existing.lastSummaryRef = summary;
            existing.lastExpanded = expanded;
          }
          continue;
        }

        hostsMutated = true;
        if (isLatestEntry) {
          insertedLatestTurnHost = true;
        }

        const host = document.createElement('div');
        host.className = TURN_SUMMARY_HOST_CLASS;
        host.setAttribute('data-wm-turn-key', turnKey);
        host.addEventListener?.('mousedown', (e) => e.stopPropagation?.());
        host.addEventListener?.('click', (e) => e.stopPropagation?.());
        host.addEventListener?.('keydown', (e) => {
          if (e?.key !== 'Escape') {
            e.stopPropagation?.();
          }
        });
        const shadow = host.attachShadow({ mode: 'open' });
        attachShadowStyles(shadow, stylesCss, { slimCapsule: true });
        syncTurnSummaryHostAppearance(host, settings, batchColorScheme);
        const widget = ChatTurnSummaryBar({
          summary,
          expanded,
          onToggleExpand: (nextExpanded) => {
            turnSummaryExpandedState.set(turnKey, Boolean(nextExpanded));
            turnSummaryExpandedVersion += 1;
            if (nextExpanded) {
              const scrollExpandedIntoView = () => {
                if (disposed || !host.isConnected) return;
                const expandScroller = findChatScrollContainer(host);
                if (
                  expandScroller &&
                  typeof host.getBoundingClientRect === 'function' &&
                  typeof expandScroller.getBoundingClientRect === 'function'
                ) {
                  const hr = host.getBoundingClientRect();
                  const sr = expandScroller.getBoundingClientRect();
                  if (hr && sr && hr.bottom > sr.bottom - 4) {
                    expandScroller.scrollTop =
                      Number(expandScroller.scrollTop || 0) + (hr.bottom - sr.bottom) + 12;
                  }
                } else {
                  host.scrollIntoView?.({ block: 'nearest' });
                }
              };
              if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(scrollExpandedIntoView);
              } else {
                scrollExpandedIntoView();
              }
            }
          },
        });
        shadow.appendChild(widget.el);
        parent.insertBefore(host, agentResponseEl.nextSibling || null);
        turnSummaryHosts.set(turnKey, {
          host,
          shadow,
          widget,
          agentResponseEl,
          turnKey,
          appearanceSig: nextAppearanceSig,
          lastSummaryRef: summary,
          lastExpanded: expanded,
        });
      }

      if (
        hostsMutated &&
        typeof document !== 'undefined' &&
        typeof document.querySelectorAll === 'function'
      ) {
        const trackedHosts = new Set(Array.from(turnSummaryHosts.values()).map((e) => e.host));
        for (const el of document.querySelectorAll(`.${TURN_SUMMARY_HOST_CLASS}`)) {
          if (!trackedHosts.has(el)) {
            try {
              el.remove?.();
            } catch {}
          }
        }
      }
    } finally {
      isSyncingTurnSummaries = false;
    }

    lastTurnSyncContainer = container;
    lastTurnSyncCascadeId = cascadeId;
    lastTurnSyncSummariesRef = summaries;
    lastTurnSyncAppearanceSig = nextAppearanceSig;
    lastTurnSyncExpandedVersion = turnSummaryExpandedVersion;
    lastTurnSyncRespCount = respCount;
    lastTurnSyncLastRespEl = lastRespEl;

    if (insertedLatestTurnHost && wasNearBottom && scroller) {
      const pinBottom = () => {
        pinBottomRaf = 0;
        if (!disposed && scroller.isConnected !== false) {
          scroller.scrollTop = scroller.scrollHeight;
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        if (pinBottomRaf && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(pinBottomRaf);
        }
        pinBottomRaf = requestAnimationFrame(pinBottom);
      } else {
        pinBottom();
      }
    }
    } finally {
      const dt = Math.max(
        0,
        (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0
      );
      overlayPerfStats.turnSummarySyncCount += 1;
      overlayPerfStats.turnSummaryMaxMs = Math.max(
        overlayPerfStats.turnSummaryMaxMs,
        Math.round(dt * 100) / 100
      );
      window.__agPerfProbe?.recordSpan?.('overlay.turnSummarySync', dt);
    }
  }

  function resolveRuntimeDockTarget() {
    return resolveActiveDockTarget({
      capsuleNode: capsuleHost,
      portalNode: portalHost,
      patchedNode: patchedActionToolbar,
    });
  }

  function isDockPlacementSynced(dock) {
    const curDockAttr = capsuleHost.getAttribute('data-dock');
    if (!capsuleHost.isConnected || !portalHost.isConnected) return false;
    if (!dock) {
      if (isIdeExtensionChatFrame()) {
        return curDockAttr === 'pending-composer' && capsuleHost.style.display === 'none';
      }
      return curDockAttr === 'fixed';
    }
    if (capsuleHost.style.display === 'none') return false;
    if (!dock.targetContainer?.contains?.(capsuleHost) || curDockAttr !== dock.kind) return false;
    if (dock.kind === 'composer') {
      if (dock.anchorNode) {
        if (!isImmediatelyBeforeNode(capsuleHost, dock.anchorNode)) return false;
      } else {
        const lastEl =
          dock.targetContainer.lastElementChild !== undefined
            ? dock.targetContainer.lastElementChild
            : dock.targetContainer.children?.[dock.targetContainer.children.length - 1] ||
              dock.targetContainer.lastChild;
        if (lastEl !== capsuleHost) return false;
      }
    }
    return true;
  }

  const isMac = () => isMacHostPlatform(telemetryStore.getState().telemetry);

  function updateFixedFallbackPosition() {
    const dockMode = capsuleHost.getAttribute('data-dock');
    if (dockMode === 'flow' || dockMode === 'ide-titlebar' || dockMode === 'composer') {
      capsuleHost.style.top = '';
      capsuleHost.style.right = '';
      return;
    }
    try {
      const vw = Number(window.innerWidth || 1280);
      const minRight = isMac() ? 12 : 144;
      let rightOffset = minRight;
      const anchor = findNativeTopRightAnchor();
      if (anchor?.getBoundingClientRect) {
        const r = anchor.getBoundingClientRect();
        if (r.width > 0 && r.left > 0 && r.left < vw) {
          rightOffset = Math.max(minRight, Math.ceil(vw - r.left + 6));
        }
      }
      capsuleHost.style.top = '7px';
      capsuleHost.style.right = `${rightOffset}px`;
    } catch {
      // 忽略回退坐标计算异常
    }
  }

  function syncCapsuleOsAttr() {
    const nextOs = isMac() ? 'mac' : 'default';
    if (capsuleHost.getAttribute('data-os') !== nextOs) {
      patchAttr(capsuleHost, 'data-os', nextOs);
      if (capsuleHost.getAttribute('data-dock') === 'fixed') {
        updateFixedFallbackPosition();
      }
    }
  }

  function measureAvailableTitlebarWidth(dockTarget) {
    try {
      const titlebar = dockTarget?.titlebar || null;
      if (dockTarget?.kind === 'composer' && titlebar?.getBoundingClientRect) {
        const cRect = titlebar.getBoundingClientRect();
        const aRect = dockTarget.anchorNode?.getBoundingClientRect?.();
        if (cRect.width > 0) {
          const leftEdge =
            Number.isFinite(dockTarget.leftClusterRightEdge) &&
            dockTarget.leftClusterRightEdge > cRect.left + 12
              ? dockTarget.leftClusterRightEdge
              : cRect.left + 12;
          const leftOccupied = Math.max(12, leftEdge - cRect.left);
          if (aRect && aRect.width > 0) {
            const rightOccupied = Math.max(aRect.width + 8, cRect.right - aRect.left);
            return cRect.width - leftOccupied - rightOccupied - 16;
          }
          if (!dockTarget.anchorNode) {
            return cRect.width - leftOccupied - 28;
          }
        }
      }

      if (dockTarget?.kind === 'ide-titlebar' && titlebar?.getBoundingClientRect) {
        const tbRect = titlebar.getBoundingClientRect();
        if (tbRect.width > 0) {
          let leftContentWidth = 12;
          const leftGroup =
            titlebar.querySelector?.(':scope > .titlebar-left') ||
            titlebar.querySelector?.('.titlebar-left');
          if (leftGroup) {
            let leftSum = 0;
            if (typeof window.getComputedStyle === 'function') {
              leftSum += parseFloat(window.getComputedStyle(leftGroup).paddingLeft) || 0;
            }
            if (leftGroup.children) {
              for (const child of leftGroup.children) {
                if (child?.getBoundingClientRect) {
                  leftSum += Math.max(0, child.getBoundingClientRect().width);
                }
              }
            }
            leftContentWidth = Math.min(Math.round(tbRect.width * 0.45), Math.max(12, leftSum));
          }

          let minCenterWidth = 0;
          const centerGroup =
            titlebar.querySelector?.(':scope > .titlebar-center') ||
            titlebar.querySelector?.('.titlebar-center');
          if (centerGroup?.getBoundingClientRect) {
            const cr = centerGroup.getBoundingClientRect();
            if (cr.width > 0 && cr.height > 0) {
              minCenterWidth = Math.min(220, Math.ceil(cr.width));
            }
          }

          let rightSiblingsWidth = 0;
          let hasVisibleWindowControls = false;
          const rightGroup = dockTarget.targetContainer;
          if (rightGroup?.children) {
            for (const child of rightGroup.children) {
              if (child === capsuleHost || !child?.getBoundingClientRect) continue;
              const cw = Math.max(0, child.getBoundingClientRect().width);
              rightSiblingsWidth += cw;
              if (cw > 0 && child.classList?.contains?.('window-controls-container')) {
                hasVisibleWindowControls = true;
              }
            }
          }
          if (navigator?.windowControlsOverlay?.visible) {
            const wcoRect = navigator.windowControlsOverlay.getTitlebarAreaRect?.();
            if (wcoRect && wcoRect.width > 0) {
              if (!hasVisibleWindowControls && tbRect.right > wcoRect.right + 4) {
                rightSiblingsWidth += tbRect.right - wcoRect.right;
              }
              const leftOverlayInset = wcoRect.left - tbRect.left;
              if (leftOverlayInset > leftContentWidth) {
                leftContentWidth = Math.min(
                  Math.round(tbRect.width * 0.45),
                  Math.ceil(leftOverlayInset)
                );
              }
            }
          }

          return tbRect.width - leftContentWidth - minCenterWidth - rightSiblingsWidth - 28;
        }
      }

      if (titlebar?.getBoundingClientRect) {
        const tbRect = titlebar.getBoundingClientRect();
        if (tbRect.width > 0) {
          const titleEl = titlebar.firstElementChild;
          let titleInner = null;
          if (titleEl?.children?.length) {
            for (let i = 0; i < titleEl.children.length; i += 1) {
              const cand = titleEl.children[i];
              if (!cand || cand.hasAttribute?.('hidden')) continue;
              const cr = cand.getBoundingClientRect?.();
              if (cr && (cr.width > 0 || cr.height > 0 || cr.left > 0)) {
                titleInner = cand;
                break;
              }
            }
          }
          if (!titleInner && titleEl?.firstElementChild && !titleEl.firstElementChild.hasAttribute?.('hidden')) {
            titleInner = titleEl.firstElementChild;
          }
          const macTrafficReserve = isMac() ? 80 : 168;
          const contentStart = titleInner?.getBoundingClientRect
            ? Math.max(8, titleInner.getBoundingClientRect().left - tbRect.left)
            : tbRect.left < macTrafficReserve
              ? macTrafficReserve - tbRect.left
              : 12;
          let siblingButtonsWidth = 64;
          let rightPad = 8;
          const auxOpen = detectAuxSidebarOpen(document, window);
          const rightGroup = capsuleHost.parentElement;
          if (rightGroup && rightGroup !== titlebar) {
            const root =
              typeof document.querySelector === 'function'
                ? document.querySelector('div.h-screen.w-screen')
                : null;
            const rightClusterVar =
              root?.style?.getPropertyValue?.('--right-cluster-width')?.trim() || '';
            if (auxOpen) {
              rightPad = 8;
            } else if (rightClusterVar) {
              rightPad = Math.max(8, (parseFloat(rightClusterVar) || 44) - 4);
            } else if (typeof window.getComputedStyle === 'function') {
              rightPad = parseFloat(window.getComputedStyle(rightGroup).paddingRight) || 0;
            }
            if (rightGroup.children) {
              let sum = 0;
              for (const child of rightGroup.children) {
                if (child !== capsuleHost && child.getBoundingClientRect) {
                  sum += child.getBoundingClientRect().width;
                }
              }
              if (sum > 0) siblingButtonsWidth = sum + 8;
            }
          }
          const isDesktopTitlebar = Boolean(
            !titlebar.classList?.contains?.('titlebar-container') &&
              titlebar.getAttribute?.('data-testid') !== 'pane-title-bar'
          );
          if (isDesktopTitlebar) {
            const curTel = telemetryStore.getState().telemetry;
            const showMulti = curTel?.settings?.showTopbarMultiSession !== false;
            const curUpdateMode = normalizeClientUpdateMode(
              curTel?.settings?.pluginUpdateMode,
              curTel?.settings?.autoUpdatePlugin
            );
            const hasUpdate =
              Boolean(curTel?.cloudStatus?.updateAvailable) && curUpdateMode !== 'off';
            const slots = normalizeClientTopbarSlots(curTel?.settings?.topbarCapsuleSlots);
            const hasSwarm = !swarmBtn.hasAttribute('hidden');
            const sshVisible = Boolean(
              topbarSshSwitcher.hostEl.isConnected &&
                !topbarSshSwitcher.hostEl.hasAttribute('hidden')
            );
            const segCount =
              typeof titlebar.querySelectorAll === 'function'
                ? titlebar.querySelectorAll('[data-testid="breadcrumb-segment"]').length
                : 0;
            const plan = computeTopbarTitlebarPlan({
              titlebarWidth: tbRect.width,
              contentStart,
              rightSiblingsWidth: siblingButtonsWidth,
              rightPad,
              sshVisible,
              hasTwoPartBreadcrumb: segCount === 2,
              auxOpen,
              showMulti,
              hasUpdate,
              hasSwarm,
              slots,
              currentStacked: titlebarStackedState,
              currentSshCompact: titlebarSshCompactState,
            });
            lastDesktopTitlebarPlan = {
              ...plan,
              titlebar,
              leftContainer: resolveTitlebarLeftContainer(titlebar),
              rightGroup:
                rightGroup && rightGroup !== titlebar
                  ? rightGroup
                  : titlebar.querySelector?.(':scope > div.shrink-0') || null,
              sshVisible,
            };
            return plan.capsuleAvailWidth;
          }
          return tbRect.width - contentStart - 180 - rightPad - siblingButtonsWidth;
        }
      }
      if (window.innerWidth) {
        return window.innerWidth - 360;
      }
    } catch {
      // 忽略测量异常
    }
    return 320;
  }

  function positionFloatingElements() {
    if (disposed || !capsuleBtn.getBoundingClientRect) return;
    try {
      const bRect = capsuleBtn.getBoundingClientRect();
      if (bRect.width === 0 && bRect.height === 0) return;
      const vw = Number(window.innerWidth || 1280);
      const vh = Number(window.innerHeight || 800);
      const navRight = getLeftSidebarRightEdge(vw);
      const minLeft = navRight > 0 ? Math.max(12, navRight + 12) : 12;
      const curSettings = telemetryStore.getState().telemetry?.settings;
      const panelScale =
        PANEL_SCALE_FACTORS[normalizeClientFontScale(curSettings?.fontScale)] ?? 1;
      const defaultCardW = Math.min(
        Math.round(FLOATING_CARD_WIDTH * panelScale),
        Math.max(280, vw - 24)
      );
      const defaultMultiW = Math.min(
        Math.round(MULTI_PANEL_WIDTH * panelScale),
        Math.max(280, vw - 24)
      );
      const isDockComposer = capsuleHost.getAttribute('data-dock') === 'composer';

      if (multiOpen) {
        const mRect = multiBtn.getBoundingClientRect?.() || bRect;
        const anchorRect = mRect.width > 0 || mRect.height > 0 ? mRect : bRect;
        const rawW =
          Number(multiPanelEl.offsetWidth) ||
          Number(multiPanelEl.getBoundingClientRect?.().width) ||
          defaultMultiW;
        const panelW = Math.min(rawW, Math.max(280, vw - minLeft - 12));
        const panelH =
          Number(multiPanelEl.offsetHeight) ||
          Number(multiPanelEl.getBoundingClientRect?.().height) ||
          320;
        const spaceBelowMulti = vh - anchorRect.bottom - 12;
        const spaceAboveMulti = anchorRect.top - 16;
        const openMultiAbove =
          (isDockComposer && spaceAboveMulti > spaceBelowMulti) ||
          (anchorRect.bottom + 6 + panelH > vh - 8 && spaceAboveMulti > spaceBelowMulti);

        let top;
        let maxMultiH;
        if (openMultiAbove) {
          maxMultiH = Math.max(180, Math.floor(anchorRect.top - 20));
          multiPanelEl.style.maxHeight = `${maxMultiH}px`;
          const effMultiH = Math.min(Number(multiPanelEl.offsetHeight) || panelH, maxMultiH);
          top = Math.max(12, Math.round(anchorRect.top - effMultiH - 8));
        } else {
          top = Math.max(38, Math.round(anchorRect.bottom + 6));
          maxMultiH = Math.max(240, vh - top - 12);
          multiPanelEl.style.maxHeight = `${maxMultiH}px`;
        }
        patchClasses(multiPanelEl, { 'is-above': openMultiAbove });
        let left = Math.round(anchorRect.left);
        left = Math.min(left, vw - panelW - 12);
        left = Math.max(minLeft, left);
        multiPanelEl.style.top = `${top}px`;
        multiPanelEl.style.left = `${left}px`;
      }

      const rightAnchorEdge =
        !topbarUpdateBtn.hasAttribute('hidden') && topbarUpdateBtn.getBoundingClientRect
          ? Math.max(bRect.right, topbarUpdateBtn.getBoundingClientRect().right || 0)
          : bRect.right;

      if (popoverOpen) {
        const maxPopCardW = Math.max(280, vw - minLeft - 12);
        const popWidthMode = normalizeClientPopoverWidthMode(curSettings?.popoverWidthMode);
        let desiredPopW = Math.min(Math.round(POPOVER_BASE_WIDTH * panelScale), maxPopCardW);
        if (popWidthMode === 'custom') {
          desiredPopW = Math.min(
            normalizeClientPopoverWidth(curSettings?.popoverWidth),
            maxPopCardW
          );
        } else if (typeof popoverEl.querySelectorAll === 'function') {
          const panes = popoverEl.querySelectorAll('.table-viewport.is-step-table');
          for (const pane of panes) {
            let anc = pane;
            let inHiddenTree = false;
            while (anc && anc !== popoverEl) {
              if (anc.hasAttribute?.('hidden')) {
                inHiddenTree = true;
                break;
              }
              anc = anc.parentElement || anc.parentNode;
            }
            if (inHiddenTree) continue;
            const tableEl = pane.querySelector?.('.steps-data-table') || pane.firstElementChild;
            if (!tableEl) continue;
            const paneClientW = Number(pane.clientWidth || 0);
            const curPopW = Number(
              popoverEl.offsetWidth ||
                popoverEl.getBoundingClientRect?.().width ||
                POPOVER_BASE_WIDTH
            );
            let naturalTableW = 0;
            if (tableEl.style) {
              const prevW = tableEl.style.width || '';
              tableEl.style.width = 'max-content';
              naturalTableW = Math.ceil(
                Number(
                  tableEl.getBoundingClientRect?.().width ||
                    tableEl.scrollWidth ||
                    tableEl.offsetWidth ||
                    0
                )
              );
              tableEl.style.width = prevW;
            } else {
              naturalTableW = Math.ceil(Number(tableEl.scrollWidth || tableEl.offsetWidth || 0));
            }
            if (naturalTableW > 0) {
              const chromeW =
                paneClientW > 0 && curPopW >= paneClientW
                  ? Math.max(24, curPopW - paneClientW)
                  : 34;
              desiredPopW = Math.max(
                desiredPopW,
                Math.min(POPOVER_MAX_AUTO_WIDTH, maxPopCardW, naturalTableW + chromeW + 4)
              );
            }
          }
        }
        popoverEl.style.setProperty?.('--wm-popover-w', `${desiredPopW}px`);
        popoverEl.style.width = `${desiredPopW}px`;

        const rawW =
          Number(popoverEl.offsetWidth) ||
          Number(popoverEl.getBoundingClientRect?.().width) ||
          desiredPopW;
        const panelW = Math.min(rawW, maxPopCardW);
        const spaceBelowPop = vh - bRect.bottom - 12;
        const spaceAbovePop = bRect.top - 16;
        const openPopAbove =
          (isDockComposer && spaceAbovePop > spaceBelowPop) ||
          (spaceBelowPop < 360 && spaceAbovePop > spaceBelowPop);

        let top;
        if (openPopAbove) {
          const maxPopH = Math.max(240, Math.floor(bRect.top - 20));
          const targetPopH = Math.min(588, maxPopH);
          popoverEl.style.height = `${targetPopH}px`;
          popoverEl.style.maxHeight = `${maxPopH}px`;
          const actualPopH = Math.min(Number(popoverEl.offsetHeight) || targetPopH, maxPopH);
          top = Math.max(12, Math.round(bRect.top - actualPopH - 8));
        } else {
          popoverEl.style.height = '';
          top = Math.max(38, Math.min(vh - 140, Math.round(bRect.bottom + 6)));
          popoverEl.style.maxHeight = `${Math.max(240, vh - top - 12)}px`;
        }
        patchClasses(popoverEl, { 'is-above': openPopAbove });
        let left = Math.round(rightAnchorEdge - panelW);
        left = Math.min(left, vw - panelW - 12);
        left = Math.max(minLeft, left);
        popoverEl.style.top = `${top}px`;
        popoverEl.style.left = `${left}px`;
      }

      if (tooltipOpen && !popoverOpen && !multiOpen) {
        const rawW =
          Number(hoverTipEl.offsetWidth) ||
          Number(hoverTipEl.getBoundingClientRect?.().width) ||
          defaultCardW;
        const tipW = Math.min(rawW, Math.max(280, vw - minLeft - 12));
        const tipH =
          Number(hoverTipEl.offsetHeight) ||
          Number(hoverTipEl.getBoundingClientRect?.().height) ||
          480;
        const spaceBelowTip = vh - bRect.bottom - 12;
        const spaceAboveTip = bRect.top - 16;
        const openTipAbove =
          (isDockComposer && spaceAboveTip > spaceBelowTip) ||
          (bRect.bottom + 6 + tipH > vh - 8 && spaceAboveTip > spaceBelowTip);

        let top;
        if (openTipAbove) {
          const maxTipH = Math.max(220, Math.floor(bRect.top - 20));
          hoverTipEl.style.maxHeight = `${maxTipH}px`;
          const effTipH = Math.min(Number(hoverTipEl.offsetHeight) || tipH, maxTipH);
          top = Math.max(12, Math.round(bRect.top - effTipH - 8));
        } else {
          top = Math.max(38, Math.round(bRect.bottom + 6));
          hoverTipEl.style.maxHeight = `${Math.max(240, vh - top - 12)}px`;
        }
        patchClasses(hoverTipEl, { 'is-above': openTipAbove });
        let left = Math.round(rightAnchorEdge - tipW);
        left = Math.min(left, vw - tipW - 12);
        left = Math.max(minLeft, left);
        hoverTipEl.style.top = `${top}px`;
        hoverTipEl.style.left = `${left}px`;
      }
    } catch {
      // 忽略定位异常
    }
  }

  function updateResponsiveLayout(dockOverride = undefined) {
    if (disposed) return;
    lastDesktopTitlebarPlan = null;
    const dockTarget = dockOverride === undefined ? resolveRuntimeDockTarget() : dockOverride;
    const avail = measureAvailableTitlebarWidth(dockTarget);
    const plan = lastDesktopTitlebarPlan;
    if (plan) {
      titlebarStackedState = Boolean(plan.stackBreadcrumb);
      if (plan.sshCompactMode !== titlebarSshCompactState) {
        titlebarSshCompactState = plan.sshCompactMode;
        syncTopLeftSshBadge(plan.titlebar, { skipResponsiveSync: true });
      }
      syncTitlebarBreadcrumbLayout({
        titlebar: plan.titlebar,
        leftContainer: plan.leftContainer,
        sshHostEl: topbarSshSwitcher.hostEl,
        sshVisible: plan.sshVisible,
        stacked: plan.stackBreadcrumb,
      });
      syncTitlebarRightClusterLayout({
        titlebar: plan.titlebar,
        rightGroup: plan.rightGroup,
        capsuleHostEl: capsuleHost,
      });
      patchAttr(capsuleHost, 'data-dense', plan.capsuleDense ? '1' : null);
    } else {
      titlebarStackedState = false;
      patchAttr(capsuleHost, 'data-dense', null);
    }
    const curTel = telemetryStore.getState().telemetry;
    const showMulti = curTel?.settings?.showTopbarMultiSession !== false;
    const curUpdateMode = normalizeClientUpdateMode(
      curTel?.settings?.pluginUpdateMode,
      curTel?.settings?.autoUpdatePlugin
    );
    const hasUpdate = Boolean(curTel?.cloudStatus?.updateAvailable) && curUpdateMode !== 'off';
    const slotCount = normalizeClientTopbarSlots(curTel?.settings?.topbarCapsuleSlots).length;
    const nextMode = computeCapsuleLayoutMode(avail, layoutMode, {
      showMulti,
      hasUpdate,
      slotCount,
    });
    if (nextMode !== layoutMode) {
      layoutMode = nextMode;
      capsuleHost.setAttribute('data-layout', layoutMode);
    }
    if (capsuleHost.getAttribute('data-dock') === 'fixed') {
      updateFixedFallbackPosition();
    }
    if (popoverOpen || tooltipOpen || multiOpen) {
      positionFloatingElements();
    }
  }

  let resizeObserver = null;
  let lastDockedContainer = null;
  let lastDockKind = '';

  function ensureCapsuleDocked() {
    if (disposed) return false;
    const bodyOrDoc = document.body || document.documentElement;
    if (bodyOrDoc && !portalHost.isConnected) {
      bodyOrDoc.appendChild(portalHost);
    }
    syncCapsuleOsAttr();
    ensureWorkbenchThemeObserved();

    const dockTarget = resolveRuntimeDockTarget();
    if (dockTarget) {
      if (capsuleHost.style.display === 'none') {
        capsuleHost.style.display = '';
      }
      const { kind, titlebar, targetContainer, actionToolbar } = dockTarget;
      if (kind === 'composer') {
        if (patchedActionToolbar !== actionToolbar) {
          restorePatchedActionToolbar();
          if (actionToolbar?.style) {
            patchedActionToolbar = actionToolbar;
            patchedActionToolbarPrevMargin = actionToolbar.style.marginLeft || '';
            actionToolbar.style.marginLeft = '0px';
          }
        }
        if (dockTarget.anchorNode) {
          if (
            (capsuleHost.parentElement || capsuleHost.parentNode) !== targetContainer ||
            !isImmediatelyBeforeNode(capsuleHost, dockTarget.anchorNode)
          ) {
            targetContainer.insertBefore(capsuleHost, dockTarget.anchorNode);
          }
        } else {
          const lastEl =
            targetContainer.lastElementChild !== undefined
              ? targetContainer.lastElementChild
              : targetContainer.children?.[targetContainer.children.length - 1] ||
                targetContainer.lastChild;
          if (
            (capsuleHost.parentElement || capsuleHost.parentNode) !== targetContainer ||
            lastEl !== capsuleHost
          ) {
            targetContainer.appendChild(capsuleHost);
          }
        }
        patchAttr(capsuleHost, 'data-dock', 'composer');
        patchAttr(
          capsuleHost,
          'data-composer-push',
          dockTarget.needsAutoMarginTransfer ? '1' : null
        );
      } else if (kind === 'ide-titlebar') {
        if (patchedActionToolbar !== actionToolbar) {
          restorePatchedActionToolbar();
          if (actionToolbar?.style) {
            patchedActionToolbar = actionToolbar;
            patchedActionToolbarPrevMargin = actionToolbar.style.marginLeft || '';
            actionToolbar.style.marginLeft = '0px';
          }
        }
        if (capsuleHost.parentElement !== targetContainer || targetContainer.firstChild !== capsuleHost) {
          if (targetContainer.firstChild) {
            targetContainer.insertBefore(capsuleHost, targetContainer.firstChild);
          } else {
            targetContainer.appendChild(capsuleHost);
          }
        }
        patchAttr(capsuleHost, 'data-dock', 'ide-titlebar');
        patchAttr(capsuleHost, 'data-composer-push', null);
      } else {
        restorePatchedActionToolbar();
        if (capsuleHost.parentElement !== targetContainer) {
          if (targetContainer.firstChild && targetContainer !== titlebar) {
            targetContainer.insertBefore(capsuleHost, targetContainer.firstChild);
          } else {
            targetContainer.appendChild(capsuleHost);
          }
        }
        patchAttr(capsuleHost, 'data-dock', 'flow');
        patchAttr(capsuleHost, 'data-composer-push', null);
      }
      if (capsuleHost.style.top) capsuleHost.style.top = '';
      if (capsuleHost.style.right) capsuleHost.style.right = '';
      lastDockedContainer = targetContainer || null;
      lastDockKind = kind || '';

      if (observedTitlebar !== titlebar) {
        observedTitlebar = titlebar;
        try {
          if (resizeObserver) {
            resizeObserver.disconnect();
            resizeObserver.observe(titlebar);
            if (document.body) resizeObserver.observe(document.body);
          }
        } catch {
          // 忽略观察器异常
        }
      }
    } else if (isIdeExtensionChatFrame()) {
      restorePatchedActionToolbar();
      if (popoverOpen) setPopoverOpen(false);
      if (multiOpen) setMultiOpen(false);
      if (tooltipOpen) setTooltipOpen(false);
      if (bodyOrDoc && (capsuleHost.parentElement || capsuleHost.parentNode) !== bodyOrDoc) {
        bodyOrDoc.appendChild(capsuleHost);
      }
      capsuleHost.style.display = 'none';
      patchAttr(capsuleHost, 'data-dock', 'pending-composer');
      patchAttr(capsuleHost, 'data-composer-push', null);
      lastDockedContainer = null;
      lastDockKind = '';
    } else if (bodyOrDoc) {
      if (capsuleHost.style.display === 'none') {
        capsuleHost.style.display = '';
      }
      restorePatchedActionToolbar();
      if (capsuleHost.parentElement !== bodyOrDoc) {
        bodyOrDoc.appendChild(capsuleHost);
      }
      patchAttr(capsuleHost, 'data-dock', 'fixed');
      patchAttr(capsuleHost, 'data-composer-push', null);
      lastDockedContainer = null;
      lastDockKind = '';
      updateFixedFallbackPosition();
    }

    syncTopLeftSshBadge(dockTarget?.kind === 'flow' ? dockTarget.titlebar : null, {
      skipResponsiveSync: true,
    });
    updateResponsiveLayout(dockTarget);
    return Boolean(capsuleHost.isConnected && portalHost.isConnected);
  }

  function scheduleDockSync() {
    if (disposed) return;
    if (typeof requestAnimationFrame === 'function') {
      if (dockRafId) return;
      dockRafId = requestAnimationFrame(() => {
        dockRafId = 0;
        ensureCapsuleDocked();
      });
    } else {
      ensureCapsuleDocked();
    }
  }

  function refreshActiveViewScrollbars() {
    if (!appInstance) return;
    const activeView = uiStore.getState().activeView;
    const refs = appInstance.refs;
    if (activeView === 'overview') {
      refs?.overviewView?.refs?.viewScrollbar?.refresh();
    } else if (activeView === 'consumption') {
      refs?.consumptionView?.refs?.viewScrollbar?.refresh();
    } else if (activeView === 'steps') {
      refs?.stepsView?.refs?.refreshStepTableViewport?.();
      refs?.stepsView?.refs?.stepsScroll?.refresh();
      refs?.stepsView?.refs?.modelsScroll?.refresh();
    } else if (activeView === 'settings') {
      refs?.settingsView?.refs?.viewScrollbar?.refresh();
    }
  }

  function setMultiOpen(nextOpen, { pinned = false, instant = false } = {}) {
    const targetOpen = Boolean(nextOpen);
    if (targetOpen && multiLeaveTimer) {
      clearTimeout(multiLeaveTimer);
      multiLeaveTimer = null;
    }
    if (targetOpen) {
      setTooltipOpen(false);
      if (pinned && popoverOpen) {
        setPopoverOpen(false);
      }
    }
    const nextPinned = targetOpen ? Boolean(pinned) : false;
    const stateChanged = multiOpen !== targetOpen || multiPinned !== nextPinned;
    multiOpen = targetOpen;
    multiPinned = nextPinned;
    patchClasses(multiBtn, { 'is-open': multiOpen && multiPinned });
    patchAttr(multiBtn, 'aria-expanded', multiOpen ? 'true' : 'false');
    patchAttr(multiPinBadge, 'hidden', !multiPinned);
    if (!stateChanged) return;
    patchClasses(multiPanelEl, { 'is-instant': Boolean(instant && multiOpen) });
    patchAttr(multiPanelEl, 'hidden', !multiOpen);
    if (multiOpen) {
      ensurePortalStyles();
      ensureMultiRunningWidget();
      renderCapsuleTelemetry();
      multiRunningWidget?.refs?.resumeTicker();
      positionFloatingElements();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => positionFloatingElements());
      }
    } else {
      multiRunningWidget?.refs?.pauseTicker();
    }
  }

  function canOpenHoverTooltip() {
    const curTel = telemetryStore.getState().telemetry;
    const hoverMods = normalizeClientHoverModules(curTel?.settings?.hoverModules);
    const curUpdateMode = normalizeClientUpdateMode(
      curTel?.settings?.pluginUpdateMode,
      curTel?.settings?.autoUpdatePlugin
    );
    const hasUpd = Boolean(curTel?.cloudStatus?.updateAvailable) && curUpdateMode !== 'off';
    return hoverMods.length > 0 || hasUpd;
  }

  function setTooltipOpen(nextOpen, { instant = false } = {}) {
    const targetOpen = Boolean(
      nextOpen && !popoverOpen && !(multiOpen && multiPinned) && canOpenHoverTooltip()
    );
    if (targetOpen && hoverLeaveTimer) {
      clearTimeout(hoverLeaveTimer);
      hoverLeaveTimer = null;
    }
    if (targetOpen && multiOpen && !multiPinned) {
      setMultiOpen(false);
    }
    if (tooltipOpen === targetOpen) return;
    tooltipOpen = targetOpen;
    patchClasses(hoverTipEl, { 'is-instant': Boolean(instant && targetOpen) });
    patchAttr(hoverTipEl, 'hidden', !tooltipOpen);
    if (tooltipOpen) {
      ensurePortalStyles();
      renderHoverWidgets();
      hoverWidgetHost?.resumeTickers();
      positionFloatingElements();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => positionFloatingElements());
      }
    } else {
      hoverWidgetHost?.pauseTickers();
    }
  }

  function setPopoverOpen(nextOpen, { instant = false } = {}) {
    const targetOpen = Boolean(nextOpen);
    if (targetOpen) {
      if (topbarSshSwitcher.isOpen()) {
        topbarSshSwitcher.closeMenu({ restoreFocus: false });
      }
      setTooltipOpen(false);
      if (multiOpen) {
        setMultiOpen(false);
      }
    }
    if (popoverOpen === targetOpen) return;
    popoverOpen = targetOpen;
    if (popoverOpen) {
      ensurePortalStyles();
      ensureAppMounted();
    }
    patchClasses(capsuleBtn, { 'is-open': popoverOpen });
    patchClasses(popoverEl, { 'is-instant': Boolean(instant && popoverOpen) });
    patchAttr(capsuleBtn, 'aria-expanded', popoverOpen ? 'true' : 'false');
    patchAttr(popoverEl, 'hidden', !popoverOpen);
    uiStore.setState({ monitorVisible: popoverOpen && !document.hidden }, { sync: true });
    if (popoverOpen) {
      positionFloatingElements();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          positionFloatingElements();
          refreshActiveViewScrollbars();
        });
      } else {
        refreshActiveViewScrollbars();
      }
    }
  }

  function applyCapsuleSlots(slotKeys, slotCtx) {
    syncCapsuleSlotNodes(capsuleSlots, capsuleSeps, slotKeys, slotCtx);
  }

  function renderMultiRunningPanel(
    rawRunningList,
    runningCount,
    runningSubCount,
    hostRouteConversationId,
    runningSwarmCount = 0
  ) {
    if (!multiOpen || document.hidden) {
      multiRunningWidget?.refs?.pauseTicker();
      return;
    }
    const isPureSwarm = runningSubCount > 0 && runningSwarmCount === runningSubCount;
    patchText(
      multiRunningMetaEl,
      runningCount > 0
        ? runningSubCount > 0
          ? t(isPureSwarm ? 'multi.metaWithSwarm' : 'multi.metaWithSubs', {
              main: runningCount,
              subs: runningSubCount,
            })
          : t('multi.metaMainOnly', { main: runningCount })
        : t('multi.allIdle')
    );
    patchAttr(multiEmptyEl, 'hidden', runningCount > 0);
    ensureMultiRunningWidget().refs.update({
      items: rawRunningList,
      hostRouteConversationId,
    });
  }

  function renderHoverWidgets() {
    const { telemetry, minuteTick } = telemetryStore.getState();
    ensureHoverWidgetHost().update({
      moduleKeys: normalizeClientHoverModules(telemetry?.settings?.hoverModules),
      data: telemetry,
      minuteTick: Number(minuteTick || Math.floor(Date.now() / 30000)),
    });
  }

  // --- 4. 实时遥测状态绑定（双胶囊与多会话/动态组件浮层就地更新，零硬编码、零布局跳动） ---
  function renderCapsuleTelemetry() {
    if (disposed) return;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    try {
    const telSt = telemetryStore.getState();
    const uiSt = uiStore.getState();
    const telemetry = telSt.telemetry;

    setI18nLanguage(telemetry?.settings?.language);
    syncPortalAppearance(telemetry?.settings);
    syncCapsuleOsAttr();

    const showMulti = telemetry?.settings?.showTopbarMultiSession !== false;
    patchAttr(multiBtn, 'hidden', !showMulti);
    patchAttr(capsuleHost, 'data-multi', showMulti ? 'on' : 'off');
    if (!showMulti && multiOpen) {
      setMultiOpen(false);
    }

    const slotKeys = normalizeClientTopbarSlots(telemetry?.settings?.topbarCapsuleSlots);
    const layoutInputsChanged =
      showMulti !== lastShowMulti || slotKeys.length !== lastSlotCount;
    if (layoutInputsChanged) {
      lastShowMulti = showMulti;
      lastSlotCount = slotKeys.length;
      updateResponsiveLayout();
    }

    if (!telemetry) {
      patchClasses(multiBtn, { 'is-running': false, 'is-waiting': false });
      patchCapsuleOdometerText(multiLabel, t('capsule.multiZero'), { resetKey: 'multi' });
      patchText(multiRunningMetaEl, t('multi.loading'));
      multiRunningWidget?.refs?.stopLiveTicker();

      applyCapsuleSlots(slotKeys, { hasTelemetry: false });
      syncOverlayPromptCacheAlert(null);
      return;
    }

    const overlayCtxAgentId = resolveOverlayCtxInspectorAgentId(
      telemetry,
      uiSt.ctxInspectorAgentId
    );
    const { agents, scopedConv: overviewScopedConv, ctxAgent, aggregated } =
      resolveScopedConversation(telemetry, 'all', overlayCtxAgentId);
    const capsuleScopedConv =
      !uiSt.selectedAgentScope || uiSt.selectedAgentScope === 'all'
        ? overviewScopedConv
        : resolveScopedConversation(telemetry, uiSt.selectedAgentScope, overlayCtxAgentId)
            .scopedConv;
    const overviewActive = overviewScopedConv || telemetry.activeConversation || {};
    const slotCtx = buildCapsuleSlotContext(telemetry, {
      scopedConv: capsuleScopedConv,
      overviewConv: overviewActive,
      ctxAgent,
      aggregated,
    });
    const {
      rawRunningList,
      runningCount,
      runningSubCount,
      runningSwarmCount,
      hasWaiting,
      multiBtnText,
    } = resolveMultiSessionCapsuleState(telemetry, {
      agents,
      aggregated,
      latestTokPerSec: overviewActive.latestTokPerSec ?? null,
      contextUsedPct: slotCtx.usedPct,
    });

    patchClasses(multiBtn, {
      'is-running': runningCount > 0 && !hasWaiting,
      'is-waiting': runningCount > 0 && hasWaiting,
    });
    patchCapsuleOdometerText(multiLabel, multiBtnText, { resetKey: 'multi' });

    renderMultiRunningPanel(
      rawRunningList,
      runningCount,
      runningSubCount,
      telSt.hostRouteConversationId,
      runningSwarmCount
    );

    patchClasses(capsuleBtn, { 'is-running': slotCtx.isRunning });
    applyCapsuleSlots(slotKeys, slotCtx);
    syncOverlayPromptCacheAlert(telemetry);

    const updateMode = normalizeClientUpdateMode(
      telemetry.settings?.pluginUpdateMode,
      telemetry.settings?.autoUpdatePlugin
    );
    const showUpdatePrompt =
      Boolean(telemetry.cloudStatus?.updateAvailable) && updateMode !== 'off';
    const latestVer = telemetry.cloudStatus?.latestPluginVersion || '';
    patchAttr(updateDot, 'hidden', !showUpdatePrompt);
    patchAttr(topbarUpdateBtn, 'hidden', !showUpdatePrompt);
    patchAttr(hoverUpdateBar, 'hidden', !showUpdatePrompt);
    if (showUpdatePrompt) {
      if (!isTopbarUpdating) {
        patchText(topbarUpdateLabel, latestVer ? `v${latestVer}` : t('capsule.newVersion'));
      }
      patchAttr(topbarUpdateBtn, 'title', t('capsule.ariaUpdateTitle'));
      patchText(
        hoverUpdateVerText,
        latestVer
          ? t('capsule.hoverNewVer', { ver: latestVer })
          : t('capsule.hoverNewVerGeneric')
      );
      const isComposerDock = capsuleHost.getAttribute('data-dock') === 'composer';
      patchText(
        hoverUpdateHintText,
        latestVer
          ? isComposerDock
            ? t('capsule.hoverUpdateHintComposer', { ver: latestVer })
            : t('capsule.hoverUpdateHintTopbar', { ver: latestVer })
          : isComposerDock
            ? t('capsule.hoverUpdateHintComposerGeneric')
            : t('capsule.hoverUpdateHintTopbarGeneric')
      );
    }
    if (showUpdatePrompt !== lastShowUpdate) {
      lastShowUpdate = showUpdatePrompt;
      updateResponsiveLayout();
    }

    // --- 同步动态悬停组件宿主（0 项且无更新提示时自动关闭悬停窗，点击完整浮窗不受影响） ---
    const hoverModuleKeys = normalizeClientHoverModules(telemetry.settings?.hoverModules);
    patchAttr(hoverWidgetsContainer, 'hidden', hoverModuleKeys.length === 0);
    if (hoverModuleKeys.length === 0 && !showUpdatePrompt && tooltipOpen) {
      setTooltipOpen(false);
    }
    if (tooltipOpen) {
      renderHoverWidgets();
      positionFloatingElements();
    }
    scheduleChatTurnSummaries();
    } finally {
      const dt = Math.max(
        0,
        (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0
      );
      const rounded = Math.round(dt * 100) / 100;
      overlayPerfStats.pollCount += 1;
      overlayPerfStats.lastRenderMs = rounded;
      overlayPerfStats.maxRenderMs = Math.max(overlayPerfStats.maxRenderMs, rounded);
      overlayPerfStats.totalRenderMs = Math.round((overlayPerfStats.totalRenderMs + dt) * 100) / 100;
      window.__agPerfProbe?.recordSpan?.('overlay.renderCapsule', dt);
    }
  }

  let lastAppliedMountMode = normalizeClientWindowMountMode(
    telemetryStore.getState().telemetry?.settings?.windowMountMode,
    telemetryStore.getState().telemetry?.settings?.enableWindowOverlay
  );

  const unsubStore = telemetryStore.subscribe(
    (st) => ({
      syncState: st.syncState,
      telemetry: st.telemetry,
      minuteTick: st.minuteTick,
      selectedConversationId: st.selectedConversationId,
    }),
    (slice) => {
      const nextMountMode = normalizeClientWindowMountMode(
        slice.telemetry?.settings?.windowMountMode,
        slice.telemetry?.settings?.enableWindowOverlay
      );
      if (slice.telemetry?.settings?.enableWindowOverlay === false || nextMountMode === 'sidebar') {
        if (popoverOpen) setPopoverOpen(false);
        if (multiOpen) setMultiOpen(false);
      } else if (nextMountMode !== lastAppliedMountMode) {
        lastAppliedMountMode = nextMountMode;
        ensureCapsuleDocked();
      }
      lastAppliedMountMode = nextMountMode;
      renderCapsuleTelemetry();
      if (popoverOpen) {
        positionFloatingElements();
      }
    }
  );

  const unsubUiScope = uiStore.subscribe(
    (st) => ({
      selectedAgentScope: st.selectedAgentScope,
      ctxInspectorAgentId: st.ctxInspectorAgentId,
      activeView: st.activeView,
      stepsSubTab: st.stepsSubTab,
      settingsSubTab: st.settingsSubTab,
      settingsStructureTab: st.settingsStructureTab,
    }),
    () => {
      renderCapsuleTelemetry();
      if (popoverOpen) {
        positionFloatingElements();
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            if (!disposed && popoverOpen) {
              positionFloatingElements();
              refreshActiveViewScrollbars();
            }
          });
        }
      }
    }
  );

  const unsubI18n = i18nStore.subscribe(
    (st) => st.locale,
    () => {
      patchAttr(multiBtn, 'aria-label', t('capsule.ariaMulti'));
      patchAttr(capsuleBtn, 'aria-label', t('capsule.ariaMonitor'));
      patchAttr(swarmBtn, 'aria-label', t('capsule.ariaSwarm'));
      patchAttr(swarmBtn, 'title', t('capsule.ariaSwarm'));
      patchAttr(topbarUpdateBtn, 'aria-label', t('capsule.ariaUpdateTitle'));
      patchAttr(topbarUpdateBtn, 'title', t('capsule.ariaUpdateTitle'));
      patchAttr(cacheAlertCloseBtn, 'aria-label', t('promptCache.dismissAlert'));
      patchAttr(cacheAlertCloseBtn, 'title', t('promptCache.dismissAlert'));
      if (!cacheAlertCopyTimer) {
        patchText(cacheAlertCopyTextEl, t('promptCache.copyCompactBtn'));
      }
      patchAttr(multiPanelEl, 'aria-label', t('multi.ariaDialog'));
      patchAttr(popoverEl, 'aria-label', t('capsule.ariaMonitor'));
      patchText(multiPinBadge, t('multi.pinned'));
      patchText(multiEmptyTextEl, t('multi.empty'));
      patchText(multiTitleTextEl, t('multi.title'));
      renderCapsuleTelemetry();
    }
  );

  // --- 5. 宿主会话路由跟随与全局交互监听 ---
  function syncHostRouteIfChanged(overrideRouteId = undefined) {
    if (disposed) return;
    const explicitId =
      typeof overrideRouteId === 'string' && overrideRouteId.trim()
        ? overrideRouteId.trim()
        : '';
    const currentRouteId = explicitId || extractHostRouteCascadeId();
    if (currentRouteId === lastObservedRouteId) return;
    lastObservedRouteId = currentRouteId;
    const st = telemetryStore.getState();
    const activeCascadeId = String(st.telemetry?.activeConversation?.cascadeId || '').trim();
    const isSameActiveRoot =
      Boolean(activeCascadeId) &&
      Boolean(currentRouteId) &&
      currentRouteId.toLowerCase() === activeCascadeId.toLowerCase();
    const isChildOfActiveRoot =
      Boolean(currentRouteId) &&
      Boolean(resolveHostRouteMatch(st.telemetry, currentRouteId)?.isChildRoute);
    const shouldPreserveSameSession =
      !currentRouteId || isSameActiveRoot || isChildOfActiveRoot;
    const nextSelectedId =
      currentRouteId && st.selectedConversationId && st.selectedConversationId !== currentRouteId
        ? ''
        : st.selectedConversationId;
    if (!shouldPreserveSameSession) {
      uiStore.setState({
        selectedAgentScope: 'all',
        ctxInspectorAgentId: getDefaultCtxInspectorAgentId(st.telemetry?.settings),
      });
    }
    void selectConversation(nextSelectedId, { hostRouteConversationId: currentRouteId });
  }

  const onDocMouseDown = (e) => {
    if (topbarSshSwitcher.isOpen() && !topbarSshSwitcher.containsEvent(e)) {
      topbarSshSwitcher.closeMenu({ restoreFocus: false });
    }
    if (popoverOpen && !isEventInside(e, popoverEl) && !isEventInside(e, capsuleHost)) {
      setPopoverOpen(false);
    }
    if (multiOpen && !multiPinned && !isEventInside(e, multiPanelEl) && !isEventInside(e, capsuleHost)) {
      setMultiOpen(false);
    }
  };

  const onDocKeyDown = (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented) {
      if (topbarSshSwitcher.isOpen()) {
        topbarSshSwitcher.closeMenu({ restoreFocus: true });
        return;
      }
      if (popoverOpen) {
        setPopoverOpen(false);
        return;
      }
      if (multiOpen && (!multiPinned || isEventInside(e, multiPanelEl))) {
        setMultiOpen(false);
      }
    }
  };

  const onWindowPointerMove = (e) => recordPointerCoords(e);
  const onWindowBlur = () => {
    hasPointerCoords = false;
    if (topbarSshSwitcher.isOpen()) {
      topbarSshSwitcher.closeMenu({ restoreFocus: false });
    }
    if (tooltipOpen) {
      setTooltipOpen(false);
    }
    if (multiOpen && !multiPinned) {
      setMultiOpen(false);
    }
  };
  const onWindowResize = () => {
    syncTopLeftSshBadge(null, { skipResponsiveSync: true });
    updateResponsiveLayout();
    positionCacheAlertElements();
  };
  const onPopState = () => syncHostRouteIfChanged();
  const onHostRouteChangeEvent = (e) => {
    if (disposed) return;
    const cid = String(e?.detail?.cascadeId || '').trim();
    syncHostRouteIfChanged(cid || undefined);
  };
  const onPreloadConversationEvent = (e) => {
    if (disposed) return;
    const cid = String(e?.detail?.cascadeId || '').trim();
    if (cid) {
      void prefetchConversationView(cid);
    }
  };
  const onOpenMonitorRequest = () => {
    if (disposed) return;
    if (!openSidebarExtension(capsuleHost)) {
      setPopoverOpen(true);
    }
  };
  const onDocFocusIn = () => syncHostRouteIfChanged();
  const onVisibilityChange = () => {
    if (document.hidden) {
      uiStore.setState({ monitorVisible: false });
      stopCacheTickTimer();
      multiRunningWidget?.refs?.pauseTicker();
      hasPointerCoords = false;
      if (topbarSshSwitcher.isOpen()) {
        topbarSshSwitcher.closeMenu({ restoreFocus: false });
      }
      if (tooltipOpen) {
        setTooltipOpen(false);
      }
      if (multiOpen && !multiPinned) {
        setMultiOpen(false);
      }
      return;
    }
    if (!document.hidden && !disposed) {
      uiStore.setState({ monitorVisible: popoverOpen });
      renderCapsuleTelemetry();
      syncHostRouteIfChanged();
      void fetchTelemetry({ force: false });
    }
  };

  let hostDomObserver = null;
  let hostDomRafId = 0;
  let hostDomMicrotaskPending = false;
  let themeSyncRafId = 0;
  let lastHostRouteCheckAt = 0;
  let hostRouteDirty = true;

  function isOverlayOrPrismNode(node) {
    if (!node || node === document?.body || node === document?.documentElement || node === document?.head) {
      return false;
    }
    const el = node.nodeType === 1 || node.tagName ? node : node.parentElement;
    if (!el || el === document?.body || el === document?.documentElement || el === document?.head) {
      return false;
    }
    if (el === capsuleHost || el === portalHost) return true;
    const id = typeof el.id === 'string' ? el.id : '';
    if (id && id.startsWith('ag-')) return true;
    const cls = el.classList;
    if (
      cls &&
      (cls.contains?.(TURN_SUMMARY_HOST_CLASS) ||
        cls.contains?.('ces-root') ||
        cls.contains?.('ces-inline') ||
        cls.contains?.('ag-omni-menu'))
    ) {
      return true;
    }
    if (
      el.hasAttribute?.('data-ag-owned') ||
      el.hasAttribute?.('data-ag-prism-style') ||
      el.hasAttribute?.('data-ag-cs-owned')
    ) {
      return true;
    }
    const pe = el.parentElement;
    if (pe === capsuleHost || pe === portalHost) return true;
    if (
      pe &&
      ((typeof pe.id === 'string' && pe.id.startsWith('ag-')) ||
        pe.hasAttribute?.('data-ag-owned') ||
        pe.hasAttribute?.('data-ag-prism-style') ||
        pe.hasAttribute?.('data-ag-cs-owned'))
    ) {
      return true;
    }
    if (typeof el.closest === 'function') {
      return Boolean(
        el.closest(
          `.${TURN_SUMMARY_HOST_CLASS}, [data-ag-owned], [data-ag-prism-style], [data-ag-cs-owned], [id^="ag-"], .ces-root, .ces-inline, .ag-omni-menu`
        )
      );
    }
    return false;
  }

  function isOverlayOrPrismRecord(r) {
    if (!r) return false;
    if (isOverlayOrPrismNode(r.target)) return true;
    if (r.type !== 'childList') return false;
    const added = r.addedNodes;
    const removed = r.removedNodes;
    const total = (added?.length || 0) + (removed?.length || 0);
    if (!total) return false;
    for (const list of [added, removed]) {
      if (!list) continue;
      for (let i = 0; i < list.length; i += 1) {
        if (!isOverlayOrPrismNode(list[i])) return false;
      }
    }
    return true;
  }

  function scheduleThemeSync() {
    if (disposed) return;
    const rafFn =
      (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame.bind(window)
        : null) || (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null);
    if (rafFn) {
      if (themeSyncRafId) return;
      themeSyncRafId = rafFn(() => {
        themeSyncRafId = 0;
        if (disposed) return;
        syncWorkbenchThemeVars();
        syncPortalAppearance(telemetryStore.getState().telemetry?.settings);
      });
      return;
    }
    syncWorkbenchThemeVars();
    syncPortalAppearance(telemetryStore.getState().telemetry?.settings);
  }

  function flushHostDomMutationCheck() {
    if (disposed) return;
    const nowMs = Date.now();
    const locPathname = String(window?.location?.pathname || '');
    const pathnameMatch = locPathname.match(/^\/c\/([a-f0-9-]{36})(?:\/|$)/i);
    let urlRouteId = pathnameMatch ? pathnameMatch[1] : '';
    if (!urlRouteId && window?.location?.search) {
      try {
        const qCid = String(new URLSearchParams(window.location.search).get('conversationId') || '').trim();
        if (/^[a-f0-9-]{36}$/i.test(qCid)) urlRouteId = qCid;
      } catch {}
    }
    const isHomeRoute = (locPathname === '/' || locPathname === '') && !urlRouteId;
    const routeChangedSinceLast = Boolean(
      (urlRouteId && urlRouteId !== lastObservedRouteId) ||
      (isHomeRoute && lastObservedRouteId)
    );
    const shouldCheckRouteAndTurns =
      hostRouteDirty || routeChangedSinceLast || nowMs - lastHostRouteCheckAt >= 250;
    if (shouldCheckRouteAndTurns) {
      lastHostRouteCheckAt = nowMs;
      hostRouteDirty = false;
      syncHostRouteIfChanged();
    }
    if (!observedWorkbench) {
      ensureWorkbenchThemeObserved();
    }
    const fastDockedOk =
      Boolean(lastDockedContainer) &&
      (lastDockKind === 'flow' || lastDockKind === 'ide-titlebar' || lastDockKind === 'composer') &&
      capsuleHost.isConnected &&
      portalHost.isConnected &&
      lastDockedContainer.isConnected &&
      capsuleHost.parentElement === lastDockedContainer &&
      capsuleHost.getAttribute('data-dock') === lastDockKind &&
      capsuleHost.style.display !== 'none';
    if (!fastDockedOk) {
      const dock = resolveRuntimeDockTarget();
      if (!isDockPlacementSynced(dock)) {
        scheduleDockSync();
      }
    }
    if (shouldCheckRouteAndTurns) {
      syncChatTurnSummaries();
    }
    syncTopLeftSshBadge();
    positionCacheAlertElements();
  }
  function scheduleHostDomMutationCheck() {
    if (disposed) return;
    const rafFn =
      (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame.bind(window)
        : null) || (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null);
    if (rafFn) {
      if (hostDomRafId) return;
      hostDomRafId = rafFn(() => {
        hostDomRafId = 0;
        flushHostDomMutationCheck();
      });
      return;
    }
    if (hostDomMicrotaskPending) return;
    hostDomMicrotaskPending = true;
    queueMicrotask(() => {
      hostDomMicrotaskPending = false;
      flushHostDomMutationCheck();
    });
  }
  try {
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => updateResponsiveLayout());
      if (document.body) resizeObserver.observe(document.body);
    }
    if (typeof MutationObserver !== 'undefined') {
      themeObserver = new MutationObserver((records) => {
        if (
          Array.isArray(records) &&
          records.length > 0 &&
          records.every(isOverlayOrPrismRecord)
        ) {
          return;
        }
        scheduleThemeSync();
      });
      if (document.head) {
        themeObserver.observe(document.head, {
          childList: true,
          characterData: true,
          subtree: true,
        });
      }
      if (document.documentElement) {
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['class', 'style', 'data-theme', 'data-vscode-theme-kind'],
        });
      }
      if (document.body) {
        themeObserver.observe(document.body, {
          attributes: true,
          attributeFilter: ['class', 'style', 'data-theme', 'data-vscode-theme-kind'],
        });
      }
      const BENIGN_STREAM_TAGS = new Set([
        'SPAN', 'CODE', 'PRE', 'P', 'STRONG', 'EM', 'B', 'I', 'BR',
        'LI', 'UL', 'OL', 'A', 'SMALL', 'MARK',
      ]);
      function isBenignStreamNode(node) {
        if (!node) return true;
        if (node.nodeType === 3) return true;
        if (node.nodeType !== 1) return false;
        const tag = String(node.tagName || '').toUpperCase();
        if (!BENIGN_STREAM_TAGS.has(tag)) return false;
        if (node.getAttribute?.('contenteditable') || node.getAttribute?.('role')) return false;
        if (
          node.getAttribute?.('data-cascade-id') ||
          node.getAttribute?.('data-selected') ||
          node.getAttribute?.('data-testid')
        ) {
          return false;
        }
        const kids = node.childNodes;
        if (kids && kids.length > 8) return false;
        if (kids) {
          for (let i = 0; i < kids.length; i += 1) {
            const c = kids[i];
            if (c && c.nodeType !== 3 && !BENIGN_STREAM_TAGS.has(String(c.tagName || '').toUpperCase())) {
              return false;
            }
          }
        }
        return true;
      }
      function isPureBenignStreamingMutationBatch(records) {
        if (!Array.isArray(records) || records.length === 0) return false;
        if (
          popoverOpen ||
          tooltipOpen ||
          multiOpen ||
          !cacheAlertToastEl.hasAttribute('hidden')
        ) {
          return false;
        }
        if (!capsuleHost?.isConnected || !capsuleHost.parentElement || !portalHost?.isConnected) {
          return false;
        }
        for (let i = 0; i < records.length; i += 1) {
          const r = records[i];
          if (!r || r.type !== 'childList') return false;
          const tgt = r.target;
          if (!tgt || tgt === document.body || tgt === document.documentElement) return false;
          if (tgt.getAttribute?.('role') === 'navigation' || tgt.getAttribute?.('data-testid')) {
            return false;
          }
          const added = r.addedNodes;
          if (added) {
            for (let j = 0; j < added.length; j += 1) {
              if (!isBenignStreamNode(added[j])) return false;
            }
          }
          const removed = r.removedNodes;
          if (removed) {
            for (let j = 0; j < removed.length; j += 1) {
              if (!isBenignStreamNode(removed[j])) return false;
            }
          }
        }
        return true;
      }
      if (document.body) {
        hostDomObserver = new MutationObserver((records) => {
          if (isSyncingTurnSummaries) return;
          if (
            Array.isArray(records) &&
            records.length > 0 &&
            records.every(
              (r) =>
                r?.target === capsuleHost ||
                r?.target === portalHost ||
                r?.target?.classList?.contains?.(TURN_SUMMARY_HOST_CLASS) ||
                r?.target?.closest?.(`.${TURN_SUMMARY_HOST_CLASS}`) ||
                isOverlayOrPrismRecord(r) ||
                (r?.type === 'childList' &&
                  (r.target?.isContentEditable === true ||
                    r.target?.getAttribute?.('contenteditable') === 'true' ||
                    Boolean(r.target?.closest?.('[contenteditable="true"]'))))
            )
          ) {
            return;
          }
          if (isPureBenignStreamingMutationBatch(records)) {
            return;
          }
          if (Array.isArray(records)) {
            for (let i = 0; i < records.length; i += 1) {
              if (records[i]?.type === 'attributes') {
                hostRouteDirty = true;
                break;
              }
            }
          }
          scheduleHostDomMutationCheck();
        });
        hostDomObserver.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-cascade-id', 'data-selected'],
        });
      }
    }
  } catch {
    // 忽略观察器初始化异常
  }

  document.addEventListener?.('mousedown', onDocMouseDown, true);
  document.addEventListener?.('keydown', onDocKeyDown);
  document.addEventListener?.('focusin', onDocFocusIn);
  document.addEventListener?.('visibilitychange', onVisibilityChange);
  window.addEventListener?.('pointermove', onWindowPointerMove, { passive: true });
  window.addEventListener?.('blur', onWindowBlur);
  window.addEventListener?.('resize', onWindowResize);
  window.addEventListener?.('popstate', onPopState);
  window.addEventListener?.('ag-usage:route-change', onHostRouteChangeEvent);
  window.addEventListener?.('ag-usage:preload-conversation', onPreloadConversationEvent);
  window.addEventListener?.('ag-usage:open-monitor', onOpenMonitorRequest);
  if (typeof navigator !== 'undefined') {
    navigator.windowControlsOverlay?.addEventListener?.('geometrychange', onWindowResize);
  }

  const watchdogTimer = setInterval(() => {
    if (disposed || (typeof document !== 'undefined' && document.hidden)) return;
    syncHostRouteIfChanged();
    if (!observedWorkbench || observedWorkbench.isConnected === false) {
      ensureWorkbenchThemeObserved();
    }
    const fastDockedOk =
      Boolean(lastDockedContainer) &&
      (lastDockKind === 'flow' || lastDockKind === 'ide-titlebar' || lastDockKind === 'composer') &&
      capsuleHost.isConnected &&
      portalHost.isConnected &&
      lastDockedContainer.isConnected &&
      capsuleHost.parentElement === lastDockedContainer &&
      capsuleHost.getAttribute('data-dock') === lastDockKind &&
      capsuleHost.style.display !== 'none';
    if (!fastDockedOk) {
      const dock = resolveRuntimeDockTarget();
      if (!isDockPlacementSynced(dock)) {
        ensureCapsuleDocked();
      }
    }
    syncChatTurnSummaries();
    syncTopLeftSshBadge();
  }, 1200);

  ensureCapsuleDocked();
  renderCapsuleTelemetry();
  const allowMultiCarryOver =
    telemetryStore.getState().telemetry?.settings?.showTopbarMultiSession !== false;
  if (carryOverPopoverOpen) {
    setPopoverOpen(true, { instant: true });
  } else if (carryOverMultiPinnedOpen && allowMultiCarryOver) {
    setMultiOpen(true, { pinned: true, instant: true });
  } else if (carryOverMultiHoverOpen && allowMultiCarryOver) {
    setMultiOpen(true, { pinned: false, instant: true });
  } else if (carryOverTooltipOpen) {
    setTooltipOpen(true, { instant: true });
  }
  const stopPolling = startAsyncTelemetryLoop(2000);

  const handle = {
    bundleVersion,
    [WINDOW_OVERLAY_METHODS.ensureAlive]() {
      if (disposed) return false;
      return ensureCapsuleDocked();
    },
    [WINDOW_OVERLAY_METHODS.syncHostRoute]() {
      if (disposed) return false;
      syncHostRouteIfChanged();
      return true;
    },
    [WINDOW_OVERLAY_METHODS.updateBridge](nextBridge) {
      if (disposed || !nextBridge || typeof nextBridge !== 'object') return false;
      const port = Number(nextBridge.port || 0);
      const token = String(nextBridge.token || '');
      if (!Number.isInteger(port) || port <= 0 || !token) return false;
      const cur = readInjectedWindowBridge() || {};
      const prevEndpointId = String(cur[WINDOW_BRIDGE_ENDPOINT_KEY] || LOCAL_ENDPOINT_ID);
      const nextEndpointId =
        nextBridge[WINDOW_BRIDGE_ENDPOINT_KEY] !== undefined
          ? String(nextBridge[WINDOW_BRIDGE_ENDPOINT_KEY] || LOCAL_ENDPOINT_ID)
          : prevEndpointId;
      const portChanged = Number(cur.port || 0) !== port || String(cur.token || '') !== token;
      const endpointChanged = prevEndpointId !== nextEndpointId;
      cur.port = port;
      cur.token = token;
      cur[WINDOW_BRIDGE_ENDPOINT_KEY] = nextEndpointId;
      if (nextBridge.isRemoteEndpoint !== undefined) {
        cur.isRemoteEndpoint = Boolean(nextBridge.isRemoteEndpoint);
      }
      if (nextBridge.endpointLabel !== undefined) {
        cur.endpointLabel = String(nextBridge.endpointLabel || '');
      }
      if (portChanged || endpointChanged) {
        cur.transportMode = 'http';
      }
      if (endpointChanged) {
        if (Array.isArray(cur.rpcQueue)) {
          cur.rpcQueue.length = 0;
        }
        if (cur.rpcPending instanceof Map) {
          for (const pending of cur.rpcPending.values()) {
            try {
              const switchErr = new Error('Bridge endpoint switched');
              switchErr.name = 'AbortError';
              pending?.reject?.(switchErr);
            } catch {
              // 忽略旧端点回调异常
            }
          }
          cur.rpcPending.clear();
        }
      }
      window[WINDOW_BRIDGE_KEY] = cur;
      syncTopLeftSshBadge();
      if (endpointChanged) {
        resetTelemetryForEndpointSwitch();
        void fetchTelemetry({ force: true });
      } else {
        void fetchTelemetry({ force: false });
      }
      return true;
    },
    getTelemetrySnapshot() {
      return telemetryStore.getState().telemetry;
    },
    getPerfStats() {
      return { ...overlayPerfStats };
    },
    getLastPointer() {
      return hasPointerCoords ? { x: lastPointerX, y: lastPointerY } : null;
    },
    [WINDOW_OVERLAY_METHODS.deliverRpc](responses) {
      if (disposed) return 0;
      return deliverCdpBridgeResponses(responses);
    },
    [WINDOW_OVERLAY_METHODS.openEfficiencyComparison](payload = {}) {
      if (disposed) return false;
      if (Array.isArray(payload?.items)) {
        setEfficiencyCompareItems(payload.items, { persist: true });
      } else {
        syncEfficiencyCompareFromStorage();
      }
      return focusOrOpenSidebarExtension(capsuleHost, EFFICIENCY_SIDEBAR_LABEL_RE);
    },
    [WINDOW_OVERLAY_METHODS.closeEfficiencyComparison]() {
      if (disposed) return false;
      return closeSidebarExtensionTab(EFFICIENCY_SIDEBAR_LABEL_RE);
    },
    syncEfficiencyCompareItems(items) {
      if (disposed) return false;
      if (Array.isArray(items)) {
        setEfficiencyCompareItems(items, { persist: true });
      } else {
        syncEfficiencyCompareFromStorage();
      }
      return true;
    },
    [WINDOW_OVERLAY_METHODS.getEfficiencyCompareState]() {
      const st = uiStore.getState();
      const existingTab = findSidebarExtensionTab(EFFICIENCY_SIDEBAR_LABEL_RE);
      return {
        open: Boolean(existingTab),
        active: Boolean(existingTab && isSidebarTabActive(existingTab)),
        items: Array.isArray(st.efficiencyCompareItems) ? st.efficiencyCompareItems : [],
      };
    },
    open() {
      setPopoverOpen(true);
    },
    close() {
      setPopoverOpen(false);
    },
    toggle() {
      setPopoverOpen(!popoverOpen);
    },
    openMulti(pinned = true) {
      setMultiOpen(true, { pinned: Boolean(pinned) });
    },
    closeMulti() {
      setMultiOpen(false);
    },
    isOpen: () => popoverOpen,
    isHoverOpen: () => tooltipOpen,
    isMultiOpen: () => multiOpen,
    isMultiHoverOpen: () => Boolean(multiOpen && !multiPinned),
    isMultiPinnedOpen: () => Boolean(multiOpen && multiPinned),
    getLayoutMode: () => layoutMode,
    [WINDOW_OVERLAY_METHODS.getDockKind]: () => String(capsuleHost.getAttribute('data-dock') || ''),
    [WINDOW_OVERLAY_METHODS.getMountMode]: () => lastAppliedMountMode,
    [WINDOW_OVERLAY_METHODS.applyMountMode](nextMode) {
      if (disposed) return false;
      const normalized = normalizeClientWindowMountMode(nextMode, nextMode !== 'sidebar');
      const bridgeConfig = readInjectedWindowBridge();
      if (bridgeConfig) bridgeConfig.mountMode = normalized;
      const curTel = telemetryStore.getState().telemetry;
      if (curTel?.settings) {
        telemetryStore.setState({
          telemetry: {
            ...curTel,
            settings: {
              ...curTel.settings,
              windowMountMode: normalized,
              enableWindowOverlay: normalized !== 'sidebar',
            },
          },
        });
      }
      lastAppliedMountMode = normalized;
      return ensureCapsuleDocked();
    },
    [WINDOW_OVERLAY_METHODS.dispose]() {
      if (disposed) return;
      disposed = true;
      clearInterval(watchdogTimer);
      if (hoverLeaveTimer) {
        clearTimeout(hoverLeaveTimer);
        hoverLeaveTimer = null;
      }
      if (multiLeaveTimer) {
        clearTimeout(multiLeaveTimer);
        multiLeaveTimer = null;
      }
      clearPendingSidebarOpenTimers();
      multiRunningWidget?.refs?.stopLiveTicker();
      if (dockRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(dockRafId);
        dockRafId = 0;
      }
      if (pinBottomRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pinBottomRaf);
        pinBottomRaf = 0;
      }
      if (hostDomRafId || themeSyncRafId || turnSummaryRafId) {
        const cancelRaf =
          (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function'
            ? window.cancelAnimationFrame.bind(window)
            : null) || (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null);
        if (hostDomRafId) {
          cancelRaf?.(hostDomRafId);
          hostDomRafId = 0;
        }
        if (themeSyncRafId) {
          cancelRaf?.(themeSyncRafId);
          themeSyncRafId = 0;
        }
        if (turnSummaryRafId) {
          cancelRaf?.(turnSummaryRafId);
          turnSummaryRafId = 0;
        }
      }
      stopPolling();
      stopAsyncTelemetryLoop();
      stopCacheTickTimer();
      if (cacheAlertCopyTimer) {
        clearTimeout(cacheAlertCopyTimer);
        cacheAlertCopyTimer = null;
      }
      unsubStore();
      unsubUiScope();
      unsubI18n();
      try {
        resizeObserver?.disconnect();
      } catch {}
      try {
        hostDomObserver?.disconnect();
      } catch {}
      try {
        themeObserver?.disconnect();
      } catch {}
      document.removeEventListener?.('mousedown', onDocMouseDown, true);
      document.removeEventListener?.('keydown', onDocKeyDown);
      document.removeEventListener?.('focusin', onDocFocusIn);
      document.removeEventListener?.('visibilitychange', onVisibilityChange);
      window.removeEventListener?.('pointermove', onWindowPointerMove);
      window.removeEventListener?.('blur', onWindowBlur);
      window.removeEventListener?.('resize', onWindowResize);
      window.removeEventListener?.('popstate', onPopState);
      window.removeEventListener?.('ag-usage:route-change', onHostRouteChangeEvent);
      window.removeEventListener?.('ag-usage:preload-conversation', onPreloadConversationEvent);
      window.removeEventListener?.('ag-usage:open-monitor', onOpenMonitorRequest);
      if (typeof navigator !== 'undefined') {
        navigator.windowControlsOverlay?.removeEventListener?.('geometrychange', onWindowResize);
      }
      restorePatchedActionToolbar();
      clearAllTurnSummaryHosts();
      cachedConvContainerEl = null;
      cachedConvContainerCascadeId = '';
      cachedConvContainerAt = 0;
      turnSummaryExpandedState.clear();
      try {
        multiRunningWidget?.destroy();
      } catch {}
      try {
        hoverWidgetHost?.destroy();
      } catch {}
      try {
        appInstance?.destroy?.();
      } catch {}
      try {
        disconnectSshSidebarObservers();
      } catch {}
      try {
        topbarSshSwitcher.destroy();
      } catch {}
      try {
        titlebarCleanStyleEl?.remove?.();
        titlebarCleanStyleEl = null;
      } catch {}
      try {
        const cleanedTb = document.querySelector?.('[data-ag-clean-titlebar="1"]');
        if (cleanedTb) {
          clearBreadcrumbLayoutAttrs(cleanedTb, { includeRightCluster: true });
          cleanedTb.removeAttribute?.('data-ag-clean-titlebar');
        }
      } catch {}
      try {
        capsuleHost.remove();
      } catch {}
      try {
        portalHost.remove();
      } catch {}
      if (window[WINDOW_OVERLAY_KEY] === handle) {
        delete window[WINDOW_OVERLAY_KEY];
      }
    },
  };

  window[WINDOW_OVERLAY_KEY] = handle;
  return handle;
}
