/**
 * @fileoverview Per-Conversation Usage Efficiency Comparison View (ConversationEfficiencyView).
 *
 * 对比多条对话在 5h 配额维度上的逐回合效率走势与浪费归因：
 * 1. Header：标题、说明，Metric Lens (Score / Turns per 1% 5h / Waste %) 与 X-Axis (By turn / Timeline) 切换器；
 * 2. Compared Strip：对话切换开关、系列色点、当前镜头摘要、`Add conversation...` 下拉器与 `Clear all`；
 * 3. MultiEfficiencyChart：多曲线三次贝塞尔对比画布与联动提示浮层；
 * 4. Breakdown by conversation：每条活跃对话的 4 维子分、4 段浪费构成条与关键事实。
 */

import { defineComponent } from '../core/component.js';
import {
  h,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchStyleVar,
  patchText,
} from '../core/domPatch.js';
import { formatTokensPrecise, formatUsd } from '../core/formatters.js';
import { i18nStore, t } from '../i18n/index.js';
import { CustomScrollbar } from '../components/ui/CustomScrollbar.js';
import { SegmentedControl } from '../components/ui/SegmentedControl.js';
import { createMultiEfficiencyChart } from '../components/charts/MultiEfficiencyChart.js';
import {
  formatEffQuotaBurnShort,
  resolveEffScoreToneClass,
  resolveEffWasteCauseLabel,
} from '../components/charts/EfficiencyLineChart.js';
import {
  fetchConversationEfficiency,
  telemetryStore,
} from '../store/telemetryStore.js';
import {
  addEfficiencyCompareConversation,
  addEfficiencyCompareProject,
  clearEfficiencyCompareConversations,
  isEfficiencyProjectItem,
  matchesEfficiencyProjectItem,
  removeEfficiencyCompareConversation,
  setEfficiencyAlign,
  setEfficiencyLens,
  toggleEfficiencyCompareConversation,
  uiStore,
} from '../store/uiStore.js';

function buildSeriesLookupMap(seriesList) {
  const map = new Map();
  if (!Array.isArray(seriesList)) return map;
  for (let i = 0; i < seriesList.length; i += 1) {
    const s = seriesList[i];
    if (!s || typeof s !== 'object') continue;
    if (s.id) map.set(String(s.id).toLowerCase(), s);
    if (s.cascadeId) map.set(String(s.cascadeId).toLowerCase(), s);
    if (s.kind === 'project') {
      if (s.projectKey) map.set(`project:${String(s.projectKey).toLowerCase()}`, s);
      if (s.workspaceKey) map.set(`project:${String(s.workspaceKey).toLowerCase()}`, s);
    }
  }
  return map;
}

function resolveSeriesForCompareItem(item, seriesById, seriesList) {
  if (!item) return null;
  const normId = String(item.id || '').trim().toLowerCase();
  if (normId && seriesById.has(normId)) {
    return seriesById.get(normId);
  }
  if (isEfficiencyProjectItem(item)) {
    const pk = String(item.projectKey || '').trim().toLowerCase();
    if (pk && seriesById.has(`project:${pk}`)) {
      return seriesById.get(`project:${pk}`);
    }
    if (Array.isArray(seriesList)) {
      for (let i = 0; i < seriesList.length; i += 1) {
        const s = seriesList[i];
        if (s?.kind === 'project' && matchesEfficiencyProjectItem(item, s)) {
          return s;
        }
      }
    }
  }
  return null;
}

function computeCompareRequestKey(compareItems) {
  const convIds = [];
  const seenConv = new Set();
  const projKeys = [];
  const seenProj = new Set();
  for (let i = 0; i < compareItems.length; i += 1) {
    const it = compareItems[i];
    if (!it || typeof it !== 'object') continue;
    if (isEfficiencyProjectItem(it)) {
      let pk = String(it.projectKey || it.id || '').trim().toLowerCase();
      if (pk.startsWith('project:')) pk = pk.slice('project:'.length).trim();
      if (pk && !seenProj.has(pk) && projKeys.length < 12) {
        seenProj.add(pk);
        projKeys.push(pk);
      }
    } else {
      const cid = String(it.id || '').trim().toLowerCase();
      if (cid && !seenConv.has(cid) && convIds.length < 12) {
        seenConv.add(cid);
        convIds.push(cid);
      }
    }
  }
  return `${convIds.join(',')}||${projKeys.join('|')}`;
}

function formatSummaryMetricByLens(summary, lens) {
  if (!summary || !(Number(summary.calls) > 0)) return '--';
  if (lens === 'yield') {
    const v = Number(summary.turnsPer1Pct5h);
    return Number.isFinite(v) ? (v >= 10 ? v.toFixed(1) : v.toFixed(2)) : '--';
  }
  if (lens === 'waste') {
    const v = Number(summary.wastePct);
    return Number.isFinite(v) ? `${v.toFixed(1)}%` : '--';
  }
  const v = Number(summary.score);
  return Number.isFinite(v) ? String(Math.round(v)) : '--';
}

function resolveLensTone(summary, lens) {
  if (!summary || !(Number(summary.calls) > 0)) return '';
  if (lens === 'waste') {
    const w = Number(summary.wastePct || 0);
    if (w <= 10) return 'is-good';
    if (w <= 22) return 'is-mid';
    return 'is-low';
  }
  return resolveEffScoreToneClass(summary.score);
}

function createToggleChipRow({ onHoverChange }) {
  const switchInput = h('input', {
    type: 'checkbox',
    role: 'switch',
    className: 'eff-cmp-switch-input',
  });
  const switchTrack = h('span', { className: 'eff-cmp-switch-track' }, [
    h('span', { className: 'eff-cmp-switch-thumb' }),
  ]);
  const dotEl = h('span', { className: 'eff-cmp-dot' });
  const titleEl = h('span', { className: 'eff-cmp-chip-title' });
  const kindBadgeEl = h('span', { className: 'eff-cmp-kind-badge', hidden: true });
  const wsEl = h('span', { className: 'eff-cmp-chip-ws', hidden: true });
  const metricEl = h('strong', { className: 'eff-cmp-chip-val text-mono' });
  const metaEl = h('span', { className: 'eff-cmp-chip-meta text-mono' });
  const removeBtn = h('button', {
    type: 'button',
    className: 'eff-cmp-remove-btn',
    text: '×',
  });

  const rowState = { id: '' };

  switchInput.addEventListener('change', (e) => {
    e.stopPropagation();
    if (!rowState.id) return;
    toggleEfficiencyCompareConversation(rowState.id, Boolean(switchInput.checked));
  });

  removeBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!rowState.id) return;
    onHoverChange?.('');
    removeEfficiencyCompareConversation(rowState.id);
  });

  const switchLbl = h('label', { className: 'eff-cmp-toggle-label' }, [
    switchInput,
    switchTrack,
    dotEl,
    h('span', { className: 'eff-cmp-chip-text' }, [
      h('span', { className: 'eff-cmp-chip-title-line' }, [titleEl, kindBadgeEl]),
      wsEl,
    ]),
  ]);

  const rowEl = h(
    'div',
    {
      className: 'eff-cmp-chip-row',
      onMouseenter: () => {
        if (rowState.id) onHoverChange?.(rowState.id);
      },
      onMouseleave: () => {
        onHoverChange?.('');
      },
    },
    [
      switchLbl,
      h('div', { className: 'eff-cmp-chip-stats' }, [metricEl, metaEl, removeBtn]),
    ]
  );

  return {
    el: rowEl,
    update(item, seriesObj, lens) {
      rowState.id = item.id;
      const isProject = isEfficiencyProjectItem(item) || seriesObj?.kind === 'project';
      const summary = seriesObj?.summary || null;
      const resolvedTitle = seriesObj?.title || item.title || item.id;
      const rawWs = seriesObj?.workspaceName || item.workspaceName || '';
      const resolvedWs = isProject && rawWs.toLowerCase() === resolvedTitle.toLowerCase() ? '' : isProject ? '' : rawWs;

      patchClasses(rowEl, { 'is-off': !item.enabled });
      patchStyleVar(rowEl, '--series-color', item.color || '#10b981');
      switchInput.checked = Boolean(item.enabled);
      patchAttr(switchInput, 'aria-label', t('eff.compareToggleAria', { title: resolvedTitle }));
      patchAttr(removeBtn, 'aria-label', t('eff.compareRemoveAria', { title: resolvedTitle }));
      patchText(titleEl, resolvedTitle);
      patchText(kindBadgeEl, t('eff.compareProjectBadge'));
      patchAttr(kindBadgeEl, 'hidden', !isProject);
      patchText(wsEl, resolvedWs);
      patchAttr(wsEl, 'hidden', !resolvedWs);

      patchText(metricEl, formatSummaryMetricByLens(summary, lens));
      patchClasses(metricEl, {
        'is-good': resolveLensTone(summary, lens) === 'is-good',
        'is-mid': resolveLensTone(summary, lens) === 'is-mid',
        'is-low': resolveLensTone(summary, lens) === 'is-low',
      });

      const turnsCount = Number(summary?.turnCount || summary?.turns || 0);
      const qPct = Number(summary?.quotaPct || 0);
      const pctText = qPct > 0 ? (qPct < 0.1 ? qPct.toFixed(2) : qPct.toFixed(1)) : '0.0';
      if (summary && isProject) {
        const sessionsCount = Number(summary.conversationCount || seriesObj?.conversationCount || 0);
        patchText(
          metaEl,
          t('eff.compareMetaProjectSessionsQuota', {
            sessions: sessionsCount,
            turns: turnsCount,
            pct: pctText,
          })
        );
      } else {
        patchText(
          metaEl,
          summary
            ? t('eff.compareMetaTurnsQuota', { turns: turnsCount, pct: pctText })
            : '--'
        );
      }
    },
  };
}

function createSubScoreRow(labelKey) {
  const lblEl = h('span', { className: 'eff-cmp-sub-lbl', text: t(labelKey) });
  const fillEl = h('span', { className: 'eff-cmp-sub-fill' });
  const valEl = h('span', { className: 'eff-cmp-sub-val text-mono', text: '--' });
  const rowEl = h('div', { className: 'eff-cmp-sub-row' }, [
    lblEl,
    h('div', { className: 'eff-cmp-sub-track' }, [fillEl]),
    valEl,
  ]);
  return {
    el: rowEl,
    update(scoreVal, labelKeyNext) {
      if (labelKeyNext) patchText(lblEl, t(labelKeyNext));
      const n = Number(scoreVal);
      const hasVal = scoreVal !== null && scoreVal !== undefined && Number.isFinite(n);
      const clamped = hasVal ? Math.max(0, Math.min(100, Math.round(n))) : 0;
      patchStyleVar(fillEl, '--sub-pct', `${clamped}%`);
      patchText(valEl, hasVal ? String(clamped) : '--');
    },
  };
}

function createBreakdownCard() {
  const dotEl = h('span', { className: 'eff-cmp-dot' });
  const titleEl = h('h4', { className: 'eff-cmp-card-title' });
  const kindBadgeEl = h('span', { className: 'eff-cmp-kind-badge', hidden: true });
  const wsEl = h('span', { className: 'eff-cmp-chip-ws', hidden: true });
  const headlineEl = h('strong', { className: 'eff-cmp-card-score text-mono' });

  const subYield = createSubScoreRow('eff.subYield');
  const subCache = createSubScoreRow('eff.subCache');
  const subHygiene = createSubScoreRow('eff.subHygiene');
  const subClean = createSubScoreRow('eff.subClean');

  const segProd = h('span', { className: 'eff-waste-seg is-prod' });
  const segCache = h('span', { className: 'eff-waste-seg is-cache' });
  const segCtx = h('span', { className: 'eff-waste-seg is-context' });
  const segAbort = h('span', { className: 'eff-waste-seg is-abort' });
  const legProdText = h('span');
  const legCacheText = h('span');
  const legCtxText = h('span');
  const legAbortText = h('span');

  const kvStrategyKey = h('span', { className: 'eff-cmp-kv-k', text: t('eff.compareMetricStrategy') });
  const kvStrategyVal = h('span', { className: 'eff-cmp-kv-v' });
  const kvBurnKey = h('span', { className: 'eff-cmp-kv-k', text: t('eff.compareMetricBurn') });
  const kvBurnVal = h('span', { className: 'eff-cmp-kv-v text-mono' });
  const kvCtxKey = h('span', { className: 'eff-cmp-kv-k', text: t('eff.compareMetricAvgCtx') });
  const kvCtxVal = h('span', { className: 'eff-cmp-kv-v text-mono' });
  const kvCacheKey = h('span', { className: 'eff-cmp-kv-k', text: t('eff.compareMetricCacheHit') });
  const kvCacheVal = h('span', { className: 'eff-cmp-kv-v text-mono' });
  const kvWasteKey = h('span', { className: 'eff-cmp-kv-k', text: t('eff.compareMetricTopWaste') });
  const kvWasteVal = h('span', { className: 'eff-cmp-kv-v' });

  const cardEl = h('article', { className: 'card eff-cmp-card' }, [
    h('div', { className: 'eff-cmp-card-head' }, [
      h('div', { className: 'eff-cmp-card-id' }, [
        dotEl,
        h('div', { className: 'eff-cmp-card-titles' }, [
          h('div', { className: 'eff-cmp-card-title-row' }, [titleEl, kindBadgeEl]),
          wsEl,
        ]),
      ]),
      headlineEl,
    ]),
    h('div', { className: 'eff-cmp-sub-grid' }, [
      subYield.el,
      subCache.el,
      subHygiene.el,
      subClean.el,
    ]),
    h('div', { className: 'eff-waste-bar eff-cmp-waste-wrap' }, [
      h('div', { className: 'eff-waste-track' }, [segProd, segCache, segCtx, segAbort]),
      h('div', { className: 'eff-waste-legend' }, [
        h('span', { className: 'eff-waste-leg-item' }, [
          h('span', { className: 'dot-swatch eff-dot-prod' }),
          legProdText,
        ]),
        h('span', { className: 'eff-waste-leg-item' }, [
          h('span', { className: 'dot-swatch eff-dot-cache' }),
          legCacheText,
        ]),
        h('span', { className: 'eff-waste-leg-item' }, [
          h('span', { className: 'dot-swatch eff-dot-context' }),
          legCtxText,
        ]),
        h('span', { className: 'eff-waste-leg-item' }, [
          h('span', { className: 'dot-swatch eff-dot-abort' }),
          legAbortText,
        ]),
      ]),
    ]),
    h('div', { className: 'eff-cmp-kv-list' }, [
      h('div', { className: 'eff-cmp-kv-row' }, [kvStrategyKey, kvStrategyVal]),
      h('div', { className: 'eff-cmp-kv-row' }, [kvBurnKey, kvBurnVal]),
      h('div', { className: 'eff-cmp-kv-row' }, [kvCtxKey, kvCtxVal]),
      h('div', { className: 'eff-cmp-kv-row' }, [kvCacheKey, kvCacheVal]),
      h('div', { className: 'eff-cmp-kv-row' }, [kvWasteKey, kvWasteVal]),
    ]),
  ]);

  return {
    el: cardEl,
    update(item, seriesObj, lens) {
      const isProject = isEfficiencyProjectItem(item) || seriesObj?.kind === 'project';
      const s = seriesObj?.summary || {};
      const title =
        seriesObj?.found === false && item.title
          ? item.title
          : seriesObj?.title || item.title || item.id;
      const rawWs = seriesObj?.workspaceName || item.workspaceName || '';
      const ws = isProject ? '' : rawWs;
      patchStyleVar(cardEl, '--series-color', item.color || '#10b981');
      patchText(titleEl, title);
      patchText(kindBadgeEl, t('eff.compareProjectBadge'));
      patchAttr(kindBadgeEl, 'hidden', !isProject);
      patchText(wsEl, ws);
      patchAttr(wsEl, 'hidden', !ws);

      const tone = resolveLensTone(s, lens);
      patchText(headlineEl, formatSummaryMetricByLens(s, lens));
      patchClasses(headlineEl, {
        'is-good': tone === 'is-good',
        'is-mid': tone === 'is-mid',
        'is-low': tone === 'is-low',
      });

      const subs = s.subScores || {};
      subYield.update(subs.yield, 'eff.subYield');
      subCache.update(subs.cache, 'eff.subCache');
      subHygiene.update(subs.hygiene, 'eff.subHygiene');
      subClean.update(subs.clean, 'eff.subClean');

      const wb = s.wasteBreakdown || { productivePct: 100, cachePct: 0, contextPct: 0, abortErrPct: 0 };
      patchStyleVar(segProd, '--seg-w', `${Number(wb.productivePct || 0)}%`);
      patchStyleVar(segCache, '--seg-w', `${Number(wb.cachePct || 0)}%`);
      patchStyleVar(segCtx, '--seg-w', `${Number(wb.contextPct || 0)}%`);
      patchStyleVar(segAbort, '--seg-w', `${Number(wb.abortErrPct || 0)}%`);
      patchText(legProdText, t('eff.wasteBarProd', { pct: Math.round(Number(wb.productivePct || 0)) }));
      patchText(legCacheText, t('eff.wasteBarCache', { pct: Math.round(Number(wb.cachePct || 0)) }));
      patchText(legCtxText, t('eff.wasteBarContext', { pct: Math.round(Number(wb.contextPct || 0)) }));
      patchText(legAbortText, t('eff.wasteBarAbort', { pct: Math.round(Number(wb.abortErrPct || 0)) }));

      patchText(kvStrategyKey, t('eff.compareMetricStrategy'));
      patchText(kvBurnKey, t('eff.compareMetricBurn'));
      patchText(kvCtxKey, t('eff.compareMetricAvgCtx'));
      patchText(kvCacheKey, t('eff.compareMetricCacheHit'));
      patchText(kvWasteKey, t('eff.compareMetricTopWaste'));

      patchText(kvStrategyVal, s.dominantStrategy?.label || '--');
      const burnStr =
        s.quotaBasis === 'api_usd_est'
          ? formatUsd(s.costUsd || s.quotaPct || 0)
          : formatEffQuotaBurnShort(s);
      const turnsCount = Number(s.turnCount || s.turns || 0);
      if (isProject) {
        const sessionsCount = Number(s.conversationCount || seriesObj?.conversationCount || 0);
        patchText(
          kvBurnVal,
          `${burnStr} (${t('cons.workspaceSessions', { count: sessionsCount })} · ${t('eff.turnsCount', { turns: turnsCount })})`
        );
      } else {
        patchText(kvBurnVal, `${burnStr} (${t('eff.turnsCount', { turns: turnsCount })})`);
      }
      patchText(
        kvCtxVal,
        Number(s.avgContextTokens) > 0 ? formatTokensPrecise(s.avgContextTokens) : '--'
      );
      patchText(
        kvCacheVal,
        Number(s.calls) > 0 ? `${Math.round(Number(s.cacheHitPct || 0))}%` : '--'
      );
      const wasteCauseText = s.topWasteCause?.key
        ? `${resolveEffWasteCauseLabel(s.topWasteCause.key)} (${s.topWasteCause.pct}%)`
        : t('eff.compareNoWaste');
      patchText(kvWasteVal, wasteCauseText);
      patchClasses(kvWasteVal, { 'is-warn': Boolean(s.topWasteCause?.key) });
    },
  };
}

export const ConversationEfficiencyView = defineComponent({
  name: 'ConversationEfficiencyView',
  setup({ getProps, onCleanup }) {
    const titleEl = h('h2', { className: 'eff-cmp-title', text: t('eff.compareTabTitle') });
    const subtitleEl = h('p', { className: 'eff-cmp-subtitle', text: t('eff.compareSubtitle') });

    const lensControl = SegmentedControl({
      ariaLabel: t('eff.lensAria'),
      modelValue: uiStore.getState().efficiencyLens || 'score',
      options: [
        { value: 'score', label: t('eff.lensScore') },
        { value: 'yield', label: t('eff.lensYield') },
        { value: 'waste', label: t('eff.lensWaste') },
      ],
      onUpdateModelValue: (val) => setEfficiencyLens(val),
    });

    const alignControl = SegmentedControl({
      ariaLabel: t('eff.compareAxisAria'),
      modelValue: uiStore.getState().efficiencyAlign || 'turn',
      options: [
        { value: 'turn', label: t('eff.compareAlignTurn') },
        { value: 'timeline', label: t('eff.compareAlignTimeline') },
      ],
      onUpdateModelValue: (val) => setEfficiencyAlign(val),
    });

    const backBtn = h('button', {
      type: 'button',
      className: 'eff-cmp-back-btn',
      text: t('eff.compareBackToChat'),
      hidden: !getProps()?.showBackButton,
      onClick: () => {
        getProps()?.onBack?.();
      },
    });

    const stripCountEl = h('span', { className: 'eff-cmp-strip-count text-mono' });
    const addSelectEl = h('select', {
      className: 'eff-cmp-add-select',
      'aria-label': t('eff.compareAddPlaceholder'),
    });
    const clearBtnEl = h('button', {
      type: 'button',
      className: 'eff-cmp-clear-btn',
      text: t('eff.compareClearAll'),
      onClick: () => clearEfficiencyCompareConversations(),
    });
    const stripListEl = h('div', { className: 'eff-cmp-chip-list' });

    const multiChart = createMultiEfficiencyChart();
    const emptyTitleEl = h('div', { className: 'eff-cmp-empty-title' });
    const emptyDescEl = h('p', { className: 'eff-cmp-empty-desc' });
    const emptyStateEl = h('div', { className: 'eff-cmp-empty-state', hidden: true }, [
      emptyTitleEl,
      emptyDescEl,
    ]);
    const loadingEl = h('div', {
      className: 'eff-cmp-loading text-mono',
      text: t('eff.loading'),
      hidden: true,
    });
    const errorEl = h('div', { className: 'eff-cmp-error', hidden: true });

    const breakdownHeadingEl = h('h3', {
      className: 'eff-cmp-section-title',
      text: t('eff.compareBreakdownTitle'),
    });
    const breakdownGridEl = h('div', { className: 'eff-cmp-cards-grid' });
    const breakdownSectionEl = h('section', { className: 'eff-cmp-breakdown-section', hidden: true }, [
      breakdownHeadingEl,
      breakdownGridEl,
    ]);

    let hoveredId = '';
    let lastRequestedIdsKey = '';
    let lastCatalogSig = '';

    const innerEl = h('div', { className: 'eff-cmp-inner' }, [
      h('header', { className: 'eff-cmp-header' }, [
        h('div', { className: 'eff-cmp-header-text' }, [
          h('div', { className: 'eff-cmp-title-row' }, [titleEl, backBtn]),
          subtitleEl,
        ]),
        h('div', { className: 'eff-cmp-controls' }, [
          lensControl.el,
          alignControl.el,
        ]),
      ]),
      h('section', { className: 'card eff-cmp-strip-card' }, [
        h('div', { className: 'eff-cmp-strip-top' }, [
          stripCountEl,
          h('div', { className: 'eff-cmp-strip-actions' }, [addSelectEl, clearBtnEl]),
        ]),
        stripListEl,
      ]),
      h('section', { className: 'card eff-cmp-chart-card' }, [
        loadingEl,
        errorEl,
        emptyStateEl,
        multiChart.el,
      ]),
      breakdownSectionEl,
    ]);

    const scrollContentEl = h('section', { className: 'eff-cmp-view' }, [innerEl]);
    const viewScrollbar = CustomScrollbar({
      contentEl: scrollContentEl,
      className: 'view-pane eff-cmp-scroll-host',
    });

    addSelectEl.addEventListener('change', () => {
      const rawVal = String(addSelectEl.value || '').trim();
      if (!rawVal) return;
      const effData = telemetryStore.getState().efficiencyCompareData || {};
      if (rawVal.startsWith('project::')) {
        const rawKey = rawVal.slice('project::'.length).trim();
        const projectsCatalog = Array.isArray(effData.availableProjects)
          ? effData.availableProjects
          : [];
        const normRaw = rawKey.toLowerCase();
        const meta = projectsCatalog.find(
          (p) =>
            String(p?.workspaceKey || '').toLowerCase() === normRaw ||
            String(p?.workspaceName || '').toLowerCase() === normRaw
        );
        addEfficiencyCompareProject(
          {
            projectKey: meta?.workspaceKey || rawKey,
            workspaceName: meta?.workspaceName || rawKey,
            title: meta?.workspaceName || rawKey,
          },
          { activateTab: false }
        );
      } else {
        const selectedCid = (
          rawVal.startsWith('conv::') ? rawVal.slice('conv::'.length) : rawVal
        )
          .trim()
          .toLowerCase();
        if (selectedCid) {
          const catalog = Array.isArray(effData.availableConversations)
            ? effData.availableConversations
            : [];
          const meta = catalog.find(
            (c) => String(c.cascadeId || '').toLowerCase() === selectedCid
          );
          addEfficiencyCompareConversation(
            {
              id: selectedCid,
              title: meta?.title || '',
              workspaceName: meta?.workspaceName || '',
            },
            { activateTab: false }
          );
        }
      }
      addSelectEl.value = '';
    });

    function syncCatalogSelect(convCatalog, projectsCatalog, compareItems) {
      const existingSet = new Set(compareItems.map((i) => i.id));
      const projSig = projectsCatalog
        .map((p) => `${p.workspaceKey || p.workspaceName}:${p.conversationCount || 0}`)
        .join('|');
      const convSig = convCatalog.map((c) => c.cascadeId).join(',');
      const itemsSig = compareItems.map((i) => i.id).join(',');
      const sig = `${projSig}::${convSig}::${itemsSig}`;
      if (sig === lastCatalogSig) return;
      lastCatalogSig = sig;

      while (addSelectEl.firstChild) {
        addSelectEl.removeChild(addSelectEl.firstChild);
      }
      const placeholderOpt = h('option', { value: '', text: t('eff.compareAddPlaceholder') });
      addSelectEl.appendChild(placeholderOpt);

      if (projectsCatalog.length > 0) {
        const projGroup = h('optgroup', { label: t('eff.compareGroupProjects') });
        for (let i = 0; i < projectsCatalog.length; i += 1) {
          const p = projectsCatalog[i];
          const pKey = String(p?.workspaceKey || p?.workspaceName || '').trim();
          const pName = String(p?.workspaceName || pKey).trim();
          if (!pKey) continue;
          const already = compareItems.some((it) =>
            matchesEfficiencyProjectItem(it, {
              projectKey: pKey,
              workspaceName: pName,
              title: pName,
            })
          );
          const label = t('eff.compareProjectSessionsOption', {
            name: pName,
            count: Number(p?.conversationCount || 0),
          });
          projGroup.appendChild(
            h('option', {
              value: `project::${pKey}`,
              text: already ? `✓ ${label}` : label,
              disabled: already,
            })
          );
        }
        addSelectEl.appendChild(projGroup);
      }

      if (convCatalog.length > 0) {
        const convParent =
          projectsCatalog.length > 0
            ? h('optgroup', { label: t('eff.compareGroupConversations') })
            : addSelectEl;
        for (let i = 0; i < convCatalog.length; i += 1) {
          const entry = convCatalog[i];
          const cid = String(entry.cascadeId || '').toLowerCase();
          if (!cid) continue;
          const label = entry.workspaceName
            ? `${entry.title} (${entry.workspaceName})`
            : entry.title;
          convParent.appendChild(
            h('option', {
              value: `conv::${cid}`,
              text: existingSet.has(cid) ? `✓ ${label}` : label,
              disabled: existingSet.has(cid),
            })
          );
        }
        if (convParent !== addSelectEl) {
          addSelectEl.appendChild(convParent);
        }
      }
    }

    function refreshComparisonDataIfNeeded(force = false) {
      const compareItems = uiStore.getState().efficiencyCompareItems || [];
      const idsKey = computeCompareRequestKey(compareItems);
      const telSt = telemetryStore.getState();
      if (
        !force &&
        telSt.efficiencyCompareData &&
        !telSt.efficiencyCompareError &&
        (idsKey === lastRequestedIdsKey || telSt.efficiencyCompareKey === idsKey)
      ) {
        lastRequestedIdsKey = idsKey;
        return;
      }
      lastRequestedIdsKey = idsKey;
      fetchConversationEfficiency({ items: compareItems, force });
    }

    function syncAll() {
      const uiSt = uiStore.getState();
      const telSt = telemetryStore.getState();
      const props = getProps() || {};
      const compareItems = Array.isArray(uiSt.efficiencyCompareItems) ? uiSt.efficiencyCompareItems : [];
      const lens = uiSt.efficiencyLens || 'score';
      const align = uiSt.efficiencyAlign || 'turn';
      const data = telSt.efficiencyCompareData || null;
      const seriesList = Array.isArray(data?.series) ? data.series : [];
      const catalog = Array.isArray(data?.availableConversations) ? data.availableConversations : [];
      const projectsCatalog = Array.isArray(data?.availableProjects) ? data.availableProjects : [];

      patchAttr(backBtn, 'hidden', !props.showBackButton);
      patchText(titleEl, t('eff.compareTabTitle'));
      patchText(subtitleEl, t('eff.compareSubtitle'));
      patchAttr(addSelectEl, 'aria-label', t('eff.compareAddPlaceholder'));
      patchText(clearBtnEl, t('eff.compareClearAll'));
      patchText(breakdownHeadingEl, t('eff.compareBreakdownTitle'));

      lensControl.setProps({
        ariaLabel: t('eff.lensAria'),
        modelValue: lens,
        options: [
          { value: 'score', label: t('eff.lensScore') },
          { value: 'yield', label: t('eff.lensYield') },
          { value: 'waste', label: t('eff.lensWaste') },
        ],
      });
      alignControl.setProps({
        ariaLabel: t('eff.compareAxisAria'),
        modelValue: align,
        options: [
          { value: 'turn', label: t('eff.compareAlignTurn') },
          { value: 'timeline', label: t('eff.compareAlignTimeline') },
        ],
      });

      const activeCount = compareItems.filter((i) => i.enabled).length;
      patchText(
        stripCountEl,
        t('eff.compareStripLabel', { active: activeCount, total: compareItems.length })
      );
      patchAttr(clearBtnEl, 'hidden', compareItems.length === 0);
      syncCatalogSelect(catalog, projectsCatalog, compareItems);

      const seriesById = buildSeriesLookupMap(seriesList);

      const locale = i18nStore.getState().locale;
      patchKeyedList(stripListEl, compareItems, {
        keyFn: (item) => item.id,
        sigFn: (item) => {
          const s = resolveSeriesForCompareItem(item, seriesById, seriesList);
          const sum = s?.summary || null;
          return `${item.kind || 'conversation'}:${item.enabled ? 1 : 0}:${item.color}:${item.title}:${item.workspaceName}:${lens}:${locale}:${sum?.calls || 0}:${sum?.score ?? ''}:${sum?.turns || 0}:${sum?.conversationCount || 0}`;
        },
        createRow: () => {
          const row = createToggleChipRow({
            onHoverChange: (nextHover) => {
              hoveredId = nextHover || '';
              multiChart.setHoveredId(hoveredId);
            },
          });
          return { el: row.el, refs: row };
        },
        updateRow: (row, item) => {
          row.update(item, resolveSeriesForCompareItem(item, seriesById, seriesList), lens);
        },
      });

      const showEmptyNone = compareItems.length === 0;
      const showEmptyHidden = !showEmptyNone && activeCount === 0;
      const showLoading = Boolean(telSt.efficiencyCompareLoading) && activeCount > 0 && seriesList.length === 0;
      const showError = Boolean(telSt.efficiencyCompareError) && activeCount > 0 && seriesList.length === 0;

      patchAttr(loadingEl, 'hidden', !showLoading);
      patchAttr(errorEl, 'hidden', !showError);
      if (showError) patchText(errorEl, telSt.efficiencyCompareError);

      patchAttr(emptyStateEl, 'hidden', !(showEmptyNone || showEmptyHidden) || showLoading || showError);
      if (showEmptyNone) {
        patchText(emptyTitleEl, t('eff.compareEmptyTitle'));
        patchText(emptyDescEl, t('eff.compareEmptyDesc'));
      } else if (showEmptyHidden) {
        patchText(emptyTitleEl, t('eff.compareAllHiddenTitle'));
        patchText(emptyDescEl, t('eff.compareAllHiddenDesc'));
      }

      const hideChart = showEmptyNone || showEmptyHidden || showLoading || showError;
      patchAttr(multiChart.el, 'hidden', hideChart);
      if (!hideChart) {
        multiChart.update({
          seriesList,
          enabledItems: compareItems,
          lens,
          align,
          hoveredId,
        });
      }

      const enabledItemsWithData = compareItems.filter(
        (item) => item.enabled && Boolean(resolveSeriesForCompareItem(item, seriesById, seriesList))
      );
      patchAttr(breakdownSectionEl, 'hidden', enabledItemsWithData.length === 0);
      patchKeyedList(breakdownGridEl, enabledItemsWithData, {
        keyFn: (item) => item.id,
        sigFn: (item) => {
          const s = resolveSeriesForCompareItem(item, seriesById, seriesList);
          const sum = s?.summary || null;
          return `${item.kind || 'conversation'}:${item.color}:${item.title}:${item.workspaceName}:${lens}:${locale}:${sum?.calls || 0}:${sum?.score ?? ''}:${sum?.turns || 0}:${sum?.conversationCount || 0}`;
        },
        createRow: () => {
          const card = createBreakdownCard();
          return { el: card.el, refs: card };
        },
        updateRow: (card, item) => {
          card.update(item, resolveSeriesForCompareItem(item, seriesById, seriesList), lens);
        },
      });
      viewScrollbar.refresh();
    }

    const unsubUi = uiStore.subscribe(
      (s) => [s.efficiencyCompareItems, s.efficiencyLens, s.efficiencyAlign, s.efficiencyTabActive],
      () => {
        refreshComparisonDataIfNeeded(false);
        syncAll();
      },
      { immediate: false }
    );
    const unsubTel = telemetryStore.subscribe(
      (s) => [s.efficiencyCompareData, s.efficiencyCompareLoading, s.efficiencyCompareError],
      () => syncAll(),
      { immediate: false }
    );
    const unsubLocale = i18nStore.subscribe(
      (s) => s.locale,
      () => {
        lastCatalogSig = '';
        syncAll();
      },
      { immediate: false }
    );

    if (!getProps()?.deferInitialFetch) {
      refreshComparisonDataIfNeeded(false);
    }
    syncAll();

    onCleanup(() => {
      unsubUi();
      unsubTel();
      unsubLocale();
      multiChart.destroy();
      viewScrollbar.destroy();
    });

    const refresh = (force = false) => refreshComparisonDataIfNeeded(force);
    return {
      el: viewScrollbar.el,
      refs: { refresh, viewScrollbar },
      methods: { refresh },
      onPropsChange: syncAll,
    };
  },
});
