/**
 * @fileoverview 单线配额效率趋势图组件 (EfficiencyLineChart).
 *
 * 与 `TrendAreaChart` 保持统一视觉语言：
 * - 单条三次贝塞尔平滑曲线（支持 `score` 0–100、`yield` 轮次/1% 5h、`waste` 浪费占比 3 种镜头）；
 * - 空闲时段（`score === null`）绝不归零，使用柔和虚线桥接相邻活跃点；
 * - 在 `score` 镜头下绘制水平虚线 `50` 个人 30 天滚动中位数基线；
 * - 策略感知悬浮卡片展示 4 维子分条（产出/缓存/卫生/干净）、5h 配额消耗、主导策略与首要浪费原因。
 */

import {
  h,
  patchAttr,
  patchClasses,
  patchStyleVar,
  patchText,
} from '../../core/domPatch.js';
import { formatTokensPrecise, formatUsd } from '../../core/formatters.js';
import { SVG_NS } from '../../icons/SvgIcon.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';

let effChartUidCounter = 0;

export function buildEffSmoothSplinePath(points) {
  if (!points || points.length === 0) return '';
  if (points.length === 1) {
    return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  }
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const cpx1 = p0.x + (p1.x - p0.x) * 0.42;
    const cpx2 = p1.x - (p1.x - p0.x) * 0.42;
    d += ` C ${cpx1.toFixed(1)} ${p0.y.toFixed(1)}, ${cpx2.toFixed(1)} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  return d;
}

function computeEffTickIndices(slots) {
  const n = slots.length;
  if (n <= 1) return [0];
  if (n <= 8) return Array.from({ length: n }, (_, i) => i);
  const sampleLabel = String(slots[Math.floor(n / 2)]?.label || slots[0]?.label || '');
  const maxTicks = sampleLabel.length > 6 ? 5 : 6;
  const set = new Set();
  for (let k = 0; k < maxTicks; k += 1) {
    set.add(Math.round((k / (maxTicks - 1)) * (n - 1)));
  }
  return Array.from(set).sort((a, b) => a - b);
}

export function readEffSlotLensValue(slot, lens) {
  if (!slot || !(Number(slot.calls) > 0)) return null;
  if (lens === 'yield') {
    const v = Number(slot.turnsPer1Pct5h);
    return Number.isFinite(v) && v >= 0 ? v : null;
  }
  if (lens === 'waste') {
    const v = Number(slot.wastePct);
    return Number.isFinite(v) && v >= 0 ? Math.min(100, v) : null;
  }
  const v = Number(slot.score);
  return Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null;
}

export function resolveEffWasteCauseLabel(causeKey) {
  const key = String(causeKey || '');
  const map = {
    cache_break_idle_ttl: 'eff.wasteCauseIdleTtl',
    cache_break_model_switch: 'eff.wasteCauseModelSwitch',
    cache_break_post_compaction: 'eff.wasteCausePostCompaction',
    cache_break_context_churn: 'eff.wasteCauseContextChurn',
    compaction: 'eff.wasteCauseCompaction',
    deep_context: 'eff.wasteCauseDeepContext',
    static_overhead: 'eff.wasteCauseStaticOverhead',
    canceled_turn: 'eff.wasteCauseCanceled',
    step_error: 'eff.wasteCauseStepError',
    anomaly_retry: 'eff.wasteCauseAnomaly',
    tool_failed: 'eff.wasteCauseToolFailed',
  };
  return map[key] ? t(map[key]) : key;
}

export function resolveEffScoreToneClass(score) {
  if (score === null || score === undefined || !Number.isFinite(Number(score))) return '';
  const n = Number(score);
  if (n >= 65) return 'is-good';
  if (n >= 42) return 'is-mid';
  return 'is-low';
}

export function formatEffQuotaBurnShort(slot) {
  const q = Number(slot?.quotaPct || 0);
  if (!(q > 0)) return '--';
  if (slot.quotaBasis === 'api_usd_est') {
    return formatUsd(slot.costUsd || q);
  }
  const unit = slot.isWeeklyOnlyPool ? t('eff.unitWeeklyShort') : t('eff.unit5hShort');
  return `${q < 0.1 ? q.toFixed(2) : q.toFixed(1)}% ${unit}`;
}

export function createEfficiencyLineChart({ onSelectSlot = null } = {}) {
  const DEFAULT_VIEW_W = 460;
  const VIEW_H = 184;
  const TOP_Y = 26;
  const BOTTOM_Y = 164;
  const SPAN_Y = BOTTOM_Y - TOP_Y;

  let viewW = DEFAULT_VIEW_W;
  let currentSlots = [];
  let currentPts = [];
  let currentLens = 'score';
  let currentSummary = null;
  let hoveredIdx = -1;
  let lastRenderSig = '';
  let cachedSvgRect = null;
  let cachedWrapRect = null;
  let tickElsByIdx = new Map();

  function resolvePlotBounds(w) {
    const leftX = 4;
    const rightX = Math.max(leftX + 20, w - 4);
    return { leftX, rightX, spanX: rightX - leftX };
  }

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${viewW} ${VIEW_H}`);
  svg.setAttribute('class', 'trend-svg eff-svg');
  svg.setAttribute('aria-hidden', 'true');

  const gradId = `eff-area-grad-${++effChartUidCounter}`;
  const defs = document.createElementNS(SVG_NS, 'defs');
  const grad = document.createElementNS(SVG_NS, 'linearGradient');
  grad.setAttribute('id', gradId);
  grad.setAttribute('x1', '0');
  grad.setAttribute('y1', '0');
  grad.setAttribute('x2', '0');
  grad.setAttribute('y2', '1');

  const stop1 = document.createElementNS(SVG_NS, 'stop');
  stop1.setAttribute('offset', '0%');
  stop1.setAttribute('class', 'eff-grad-stop-top');
  stop1.setAttribute('stop-opacity', '0.26');

  const stop2 = document.createElementNS(SVG_NS, 'stop');
  stop2.setAttribute('offset', '100%');
  stop2.setAttribute('class', 'eff-grad-stop-bottom');
  stop2.setAttribute('stop-opacity', '0.0');

  grad.appendChild(stop1);
  grad.appendChild(stop2);
  defs.appendChild(grad);
  svg.appendChild(defs);

  // Horizontal grid lines (0, 33, 66, 100)
  const hGridGroup = document.createElementNS(SVG_NS, 'g');
  hGridGroup.setAttribute('class', 'trend-grid');
  const hGridLines = [];
  for (const y of [
    TOP_Y,
    Math.round(TOP_Y + SPAN_Y / 3),
    Math.round(TOP_Y + (SPAN_Y * 2) / 3),
    BOTTOM_Y,
  ]) {
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', '0');
    line.setAttribute('y1', String(y));
    line.setAttribute('x2', String(viewW));
    line.setAttribute('y2', String(y));
    hGridGroup.appendChild(line);
    hGridLines.push(line);
  }
  svg.appendChild(hGridGroup);

  const vGridGroup = document.createElementNS(SVG_NS, 'g');
  vGridGroup.setAttribute('class', 'trend-grid trend-v-grid');
  svg.appendChild(vGridGroup);

  // Personal 30-day rolling median baseline (y = 50 on Score lens)
  const baselineY = Math.round(BOTTOM_Y - 0.5 * SPAN_Y);
  const baselineLine = document.createElementNS(SVG_NS, 'line');
  baselineLine.setAttribute('class', 'eff-baseline-line');
  baselineLine.setAttribute('x1', '0');
  baselineLine.setAttribute('y1', String(baselineY));
  baselineLine.setAttribute('x2', String(viewW));
  baselineLine.setAttribute('y2', String(baselineY));
  svg.appendChild(baselineLine);

  const baselineLabel = document.createElementNS(SVG_NS, 'text');
  baselineLabel.setAttribute('class', 'eff-baseline-label text-mono');
  baselineLabel.setAttribute('x', String(viewW - 4));
  baselineLabel.setAttribute('y', String(baselineY - 4));
  baselineLabel.setAttribute('text-anchor', 'end');
  baselineLabel.textContent = '50';
  svg.appendChild(baselineLabel);

  // Area & solid/gap paths
  const areaGroup = document.createElementNS(SVG_NS, 'g');
  svg.appendChild(areaGroup);

  const gapPath = document.createElementNS(SVG_NS, 'path');
  gapPath.setAttribute('class', 'eff-line-gap');
  gapPath.setAttribute('fill', 'none');
  svg.appendChild(gapPath);

  const solidPath = document.createElementNS(SVG_NS, 'path');
  solidPath.setAttribute('class', 'eff-line-solid');
  solidPath.setAttribute('fill', 'none');
  svg.appendChild(solidPath);

  const dotsGroup = document.createElementNS(SVG_NS, 'g');
  dotsGroup.setAttribute('class', 'eff-dots-group');
  svg.appendChild(dotsGroup);

  // Hover crosshair & focus dot
  const hoverLine = document.createElementNS(SVG_NS, 'line');
  hoverLine.setAttribute('class', 'trend-hover-line');
  hoverLine.setAttribute('y1', '12');
  hoverLine.setAttribute('y2', String(BOTTOM_Y));
  hoverLine.setAttribute('hidden', 'true');
  svg.appendChild(hoverLine);

  const hoverDot = document.createElementNS(SVG_NS, 'circle');
  hoverDot.setAttribute('r', '3.6');
  hoverDot.setAttribute('class', 'trend-hover-dot eff-hover-dot');
  hoverDot.setAttribute('hidden', 'true');
  svg.appendChild(hoverDot);

  const summaryPill = h('span', { className: 'trend-peak-pill eff-summary-pill text-mono', text: '--' });
  const emptyOverlay = h('div', { className: 'eff-empty-overlay text-muted', hidden: true, text: '' });

  // Strategy-aware hover tooltip
  const tipTitleEl = h('span', { className: 'eff-tip-title text-mono' });
  const tipMetricEl = h('span', { className: 'eff-tip-metric text-mono' });
  const tipHeader = h('div', { className: 'eff-tip-header' }, [tipTitleEl, tipMetricEl]);

  const makeSubRow = (labelKey) => {
    const lbl = h('span', { className: 'eff-tip-sub-label', text: t(labelKey) });
    const fill = h('span', { className: 'eff-tip-sub-fill' });
    const bar = h('span', { className: 'eff-tip-sub-bar' }, [fill]);
    const val = h('span', { className: 'eff-tip-sub-val text-mono', text: '--' });
    return {
      el: h('div', { className: 'eff-tip-sub-row' }, [lbl, bar, val]),
      lbl,
      fill,
      val,
      labelKey,
    };
  };
  const subYield = makeSubRow('eff.subYield');
  const subCache = makeSubRow('eff.subCache');
  const subHygiene = makeSubRow('eff.subHygiene');
  const subClean = makeSubRow('eff.subClean');
  const tipSubGrid = h('div', { className: 'eff-tip-sub-grid' }, [
    subYield.el,
    subCache.el,
    subHygiene.el,
    subClean.el,
  ]);

  const tipMetaBurn = h('span', { className: 'eff-tip-meta-item text-mono' });
  const tipMetaTurns = h('span', { className: 'eff-tip-meta-item text-mono' });
  const tipMetaCache = h('span', { className: 'eff-tip-meta-item text-mono' });
  const tipMetaCtx = h('span', { className: 'eff-tip-meta-item text-mono' });
  const tipMetaRow = h('div', { className: 'eff-tip-meta-row' }, [
    tipMetaBurn,
    tipMetaTurns,
    tipMetaCache,
    tipMetaCtx,
  ]);

  const tipStratLabel = h('span', { className: 'eff-tip-tag-key' });
  const tipStratVal = h('span', { className: 'eff-tip-tag-val text-mono' });
  const tipStratRow = h('div', { className: 'eff-tip-tag-row', hidden: true }, [
    tipStratLabel,
    tipStratVal,
  ]);

  const tipWasteLabel = h('span', { className: 'eff-tip-tag-key' });
  const tipWasteVal = h('span', { className: 'eff-tip-tag-val is-warn text-mono' });
  const tipWasteRow = h('div', { className: 'eff-tip-tag-row', hidden: true }, [
    tipWasteLabel,
    tipWasteVal,
  ]);

  const tipIdleNote = h('div', { className: 'eff-tip-idle text-muted', hidden: true });

  const tooltipEl = h('div', { className: 'trend-tooltip eff-tooltip', hidden: true }, [
    tipHeader,
    tipIdleNote,
    tipSubGrid,
    tipMetaRow,
    tipStratRow,
    tipWasteRow,
  ]);

  const xAxisEl = h('div', { className: 'trend-x-axis' });
  const plotStage = h(
    'div',
    { className: `trend-plot-stage${typeof onSelectSlot === 'function' ? ' is-clickable' : ''}` },
    [summaryPill, svg, emptyOverlay]
  );

  const chartWrap = h('div', { className: 'trend-chart-wrap eff-chart-wrap' }, [
    plotStage,
    xAxisEl,
    tooltipEl,
  ]);

  function populateTooltip(slot) {
    if (!slot) return;
    patchText(tipTitleEl, slot.fullLabel || slot.label || '--');
    const isIdle = !(Number(slot.calls) > 0) || slot.score === null;

    patchAttr(tipIdleNote, 'hidden', !isIdle);
    patchAttr(tipSubGrid, 'hidden', isIdle);
    patchAttr(tipMetaRow, 'hidden', isIdle);

    if (isIdle) {
      patchText(tipMetricEl, t('eff.idleSlot'));
      patchClasses(tipMetricEl, { 'is-good': false, 'is-mid': false, 'is-low': false });
      patchText(tipIdleNote, t('eff.idleSlotHint'));
      patchAttr(tipStratRow, 'hidden', true);
      patchAttr(tipWasteRow, 'hidden', true);
      return;
    }

    if (currentLens === 'yield') {
      const unit =
        slot.quotaBasis === 'api_usd_est'
          ? t('eff.turnsPerUsdShort')
          : slot.isWeeklyOnlyPool
            ? t('eff.turnsPer1WeeklyShort')
            : t('eff.turnsPer1Pct5hShort');
      patchText(
        tipMetricEl,
        slot.turnsPer1Pct5h !== null ? `${slot.turnsPer1Pct5h} ${unit}` : '--'
      );
      patchClasses(tipMetricEl, { 'is-good': false, 'is-mid': false, 'is-low': false });
    } else if (currentLens === 'waste') {
      patchText(tipMetricEl, `${slot.wastePct ?? 0}% ${t('eff.lensWaste')}`);
      const w = Number(slot.wastePct || 0);
      patchClasses(tipMetricEl, {
        'is-good': w <= 15,
        'is-mid': w > 15 && w <= 35,
        'is-low': w > 35,
      });
    } else {
      patchText(tipMetricEl, `${slot.score}/100`);
      const tone = resolveEffScoreToneClass(slot.score);
      patchClasses(tipMetricEl, {
        'is-good': tone === 'is-good',
        'is-mid': tone === 'is-mid',
        'is-low': tone === 'is-low',
      });
    }

    const subs = slot.subScores || {};
    const updateSub = (row, val) => {
      patchText(row.lbl, t(row.labelKey));
      const num = Number.isFinite(Number(val)) ? Math.max(0, Math.min(100, Number(val))) : 0;
      patchStyleVar(row.fill, '--sub-pct', `${num}%`);
      patchText(row.val, String(Math.round(num)));
    };
    updateSub(subYield, subs.yield);
    updateSub(subCache, subs.cache);
    updateSub(subHygiene, subs.hygiene);
    updateSub(subClean, subs.clean);

    patchText(tipMetaBurn, formatEffQuotaBurnShort(slot));
    patchText(tipMetaTurns, t('eff.turnsCount', { turns: slot.turns || 0 }));
    patchText(tipMetaCache, `${t('eff.cacheShort')} ${slot.cacheHitPct ?? 0}%`);
    patchText(
      tipMetaCtx,
      slot.avgContextTokens > 0
        ? `${t('eff.ctxShort')} ${formatTokensPrecise(slot.avgContextTokens)}`
        : `${t('eff.ctxShort')} --`
    );

    if (slot.dominantStrategy?.label) {
      patchAttr(tipStratRow, 'hidden', false);
      patchText(tipStratLabel, t('eff.tipStrategy'));
      patchText(tipStratVal, slot.dominantStrategy.label);
    } else {
      patchAttr(tipStratRow, 'hidden', true);
    }

    if (slot.topWasteCause?.key) {
      patchAttr(tipWasteRow, 'hidden', false);
      patchText(tipWasteLabel, t('eff.tipTopWaste'));
      patchText(
        tipWasteVal,
        `${resolveEffWasteCauseLabel(slot.topWasteCause.key)} · ${slot.topWasteCause.pct}%`
      );
    } else {
      patchAttr(tipWasteRow, 'hidden', true);
    }
  }

  function positionTooltip(anchorX, anchorY) {
    const wrapRect = cachedWrapRect || chartWrap.getBoundingClientRect?.();
    const wrapW =
      wrapRect && wrapRect.width > 0 ? wrapRect.width : Number(chartWrap.clientWidth || viewW);
    const tipW = Number(tooltipEl.offsetWidth || 230);
    const tipH = Number(tooltipEl.offsetHeight || 130);
    const pad = 8;
    let left = anchorX + 12;
    if (left + tipW + pad > wrapW) {
      left = Math.max(pad, anchorX - tipW - 12);
    }
    const top = Math.max(4, Math.min(VIEW_H - tipH + 24, anchorY - tipH / 2));
    patchStyleVar(tooltipEl, '--tip-x', `${Math.round(left)}px`);
    patchStyleVar(tooltipEl, '--tip-y', `${Math.round(top)}px`);
  }

  function showHoverAtIndex(idx) {
    if (idx < 0 || idx >= currentSlots.length) {
      clearHover();
      return;
    }
    hoveredIdx = idx;
    const slot = currentSlots[idx];
    const pt = currentPts[idx];
    if (!slot || !pt) return;

    patchAttr(hoverLine, 'x1', pt.x.toFixed(1));
    patchAttr(hoverLine, 'x2', pt.x.toFixed(1));
    patchAttr(hoverLine, 'hidden', false);

    if (pt.y !== null) {
      patchAttr(hoverDot, 'cx', pt.x.toFixed(1));
      patchAttr(hoverDot, 'cy', pt.y.toFixed(1));
      patchAttr(hoverDot, 'hidden', false);
    } else {
      patchAttr(hoverDot, 'hidden', true);
    }

    for (const [tIdx, el] of tickElsByIdx.entries()) {
      patchClasses(el, { 'is-hovered': tIdx === idx });
    }

    patchAttr(tooltipEl, 'hidden', false);
    populateTooltip(slot);

    const wrapW = Number(chartWrap.clientWidth || viewW || DEFAULT_VIEW_W);
    const scaleX = viewW > 0 ? wrapW / viewW : 1;
    positionTooltip(pt.x * scaleX, pt.y !== null ? pt.y : BOTTOM_Y / 2);
  }

  function clearHover() {
    cachedSvgRect = null;
    cachedWrapRect = null;
    hoveredIdx = -1;
    patchAttr(hoverLine, 'hidden', true);
    patchAttr(hoverDot, 'hidden', true);
    patchAttr(tooltipEl, 'hidden', true);
    for (const el of tickElsByIdx.values()) {
      patchClasses(el, { 'is-hovered': false });
    }
  }

  function syncViewWidth() {
    const measured = Math.round(
      plotStage.clientWidth ||
        svg.clientWidth ||
        plotStage.getBoundingClientRect?.()?.width ||
        0
    );
    if (measured >= 160 && measured !== viewW) {
      viewW = measured;
      svg.setAttribute('viewBox', `0 0 ${viewW} ${VIEW_H}`);
      for (const line of hGridLines) {
        line.setAttribute('x1', '0');
        line.setAttribute('x2', String(viewW));
      }
      baselineLine.setAttribute('x2', String(viewW));
      baselineLabel.setAttribute('x', String(viewW - 4));
      return true;
    }
    return false;
  }

  function handlePointerMove(e) {
    if (!currentSlots.length) return;
    if (!cachedSvgRect) cachedSvgRect = svg.getBoundingClientRect?.();
    if (!cachedWrapRect) cachedWrapRect = chartWrap.getBoundingClientRect?.();
    const rect = cachedSvgRect;
    if (!rect || rect.width <= 0) {
      cachedSvgRect = null;
      return;
    }
    const relX = ((e.clientX - rect.left) / rect.width) * viewW;
    const { leftX, spanX } = resolvePlotBounds(viewW);
    const ratio = (relX - leftX) / Math.max(1, spanX);
    const idx = Math.max(
      0,
      Math.min(currentSlots.length - 1, Math.round(ratio * (currentSlots.length - 1)))
    );
    showHoverAtIndex(idx);
  }

  function handleClick(e) {
    if (!currentSlots.length || typeof onSelectSlot !== 'function') return;
    let idx = hoveredIdx;
    const rect = svg.getBoundingClientRect?.();
    if (rect && rect.width > 0 && Number.isFinite(Number(e?.clientX))) {
      const relX = ((e.clientX - rect.left) / rect.width) * viewW;
      const { leftX, spanX } = resolvePlotBounds(viewW);
      const ratio = (relX - leftX) / Math.max(1, spanX);
      idx = Math.max(
        0,
        Math.min(currentSlots.length - 1, Math.round(ratio * (currentSlots.length - 1)))
      );
    }
    const slot = currentSlots[idx];
    if (slot && Number(slot.startMs) > 0 && Number(slot.endMs) > Number(slot.startMs)) {
      onSelectSlot(slot);
    }
  }

  plotStage.addEventListener('mousemove', handlePointerMove);
  plotStage.addEventListener('click', handleClick);
  plotStage.addEventListener('mouseleave', clearHover);

  let resizeObs = null;
  if (typeof ResizeObserver === 'function') {
    resizeObs = new ResizeObserver(() => {
      cachedSvgRect = null;
      cachedWrapRect = null;
      if (syncViewWidth() && currentSlots.length > 0) {
        lastRenderSig = '';
        update({ trend: currentSlots, summary: currentSummary, lens: currentLens });
      }
    });
    resizeObs.observe(plotStage);
  }

  function destroy() {
    plotStage.removeEventListener('mousemove', handlePointerMove);
    plotStage.removeEventListener('click', handleClick);
    plotStage.removeEventListener('mouseleave', clearHover);
    resizeObs?.disconnect();
    resizeObs = null;
  }

  function update({ trend = [], summary = null, lens = 'score', loading = false, error = '' } = {}) {
    currentLens = lens === 'yield' || lens === 'waste' ? lens : 'score';
    currentSummary = summary || null;
    const slots = Array.isArray(trend) && trend.length > 0 ? trend : [];
    currentSlots = slots;

    patchClasses(chartWrap, {
      'is-lens-score': currentLens === 'score',
      'is-lens-yield': currentLens === 'yield',
      'is-lens-waste': currentLens === 'waste',
    });

    syncViewWidth();

    const locale = getEffectiveLocale();
    const values = slots.map((s) => readEffSlotLensValue(s, currentLens));
    const activeValues = values.filter((v) => v !== null);
    const hasActiveData = activeValues.length > 0;

    patchAttr(baselineLine, 'hidden', currentLens !== 'score');
    patchAttr(baselineLabel, 'hidden', currentLens !== 'score');
    patchAttr(emptyOverlay, 'hidden', hasActiveData);
    if (!hasActiveData) {
      patchText(emptyOverlay, loading ? t('eff.loading') : error || t('eff.emptyRange'));
    }

    // Y-axis domain per lens
    let yMax = 100;
    if (currentLens === 'yield') {
      const peakVal = activeValues.length > 0 ? Math.max(...activeValues) : 1;
      yMax = Math.max(1, peakVal * 1.15);
    }

    const { leftX, rightX, spanX } = resolvePlotBounds(viewW);
    const isSingle = slots.length <= 1;
    const pts = slots.map((slot, idx) => {
      const x = isSingle
        ? (leftX + rightX) / 2
        : leftX + (idx / Math.max(1, slots.length - 1)) * spanX;
      const val = values[idx];
      const y =
        val === null ? null : BOTTOM_Y - Math.max(0, Math.min(1, val / yMax)) * SPAN_Y;
      return { x, y, val, idx };
    });
    currentPts = pts;

    // Summary pill (top-left inside chart)
    if (!hasActiveData) {
      patchText(summaryPill, loading ? '...' : '--');
    } else if (currentLens === 'score' && summary && summary.score !== null) {
      const deltaStr =
        typeof summary.trendDelta === 'number' && summary.trendDelta !== 0
          ? ` (${summary.trendDelta > 0 ? '+' : ''}${summary.trendDelta})`
          : '';
      patchText(summaryPill, `${t('eff.scoreLabel')} ${summary.score}${deltaStr}`);
    } else if (currentLens === 'yield' && summary && summary.turnsPer1Pct5h !== null) {
      const unit =
        summary.quotaBasis === 'api_usd_est'
          ? t('eff.turnsPerUsdShort')
          : summary.isWeeklyOnlyPool
            ? t('eff.turnsPer1WeeklyShort')
            : t('eff.turnsPer1Pct5hShort');
      patchText(summaryPill, `${summary.turnsPer1Pct5h} ${unit}`);
    } else if (currentLens === 'waste' && summary && summary.wastePct !== null) {
      patchText(summaryPill, `${t('eff.lensWaste')} ${summary.wastePct}%`);
    } else {
      patchText(summaryPill, '--');
    }
    patchStyleVar(summaryPill, '--peak-x', '16%');

    const sig =
      `${locale}|${currentLens}|${viewW}|` +
      slots.map((s, i) => `${s.startMs || ''}:${s.label || ''}:${values[i] ?? 'n'}`).join('|');

    if (sig !== lastRenderSig) {
      lastRenderSig = sig;

      // Split into contiguous active runs; bridge idle gaps with subtle dashed segments
      const runs = [];
      let curRun = [];
      for (let i = 0; i < pts.length; i += 1) {
        if (pts[i].y !== null) {
          curRun.push(pts[i]);
        } else if (curRun.length > 0) {
          runs.push(curRun);
          curRun = [];
        }
      }
      if (curRun.length > 0) runs.push(curRun);

      let solidD = '';
      let gapD = '';
      while (areaGroup.firstChild) areaGroup.removeChild(areaGroup.firstChild);
      while (dotsGroup.firstChild) dotsGroup.removeChild(dotsGroup.firstChild);

      for (let r = 0; r < runs.length; r += 1) {
        const run = runs[r];
        if (run.length >= 2) {
          const runLineD = buildEffSmoothSplinePath(run);
          solidD += (solidD ? ' ' : '') + runLineD;
          const areaEl = document.createElementNS(SVG_NS, 'path');
          areaEl.setAttribute('fill', `url(#${gradId})`);
          areaEl.setAttribute(
            'd',
            `${runLineD} L ${run[run.length - 1].x.toFixed(1)} ${BOTTOM_Y} L ${run[0].x.toFixed(1)} ${BOTTOM_Y} Z`
          );
          areaGroup.appendChild(areaEl);
        } else if (run.length === 1) {
          const dot = document.createElementNS(SVG_NS, 'circle');
          dot.setAttribute('cx', run[0].x.toFixed(1));
          dot.setAttribute('cy', run[0].y.toFixed(1));
          dot.setAttribute('r', '3.1');
          dot.setAttribute('class', 'eff-single-dot');
          dotsGroup.appendChild(dot);
        }
        if (r > 0) {
          const prevEnd = runs[r - 1][runs[r - 1].length - 1];
          const nextStart = run[0];
          gapD += `${gapD ? ' ' : ''}M ${prevEnd.x.toFixed(1)} ${prevEnd.y.toFixed(1)} L ${nextStart.x.toFixed(1)} ${nextStart.y.toFixed(1)}`;
        }
      }

      patchAttr(solidPath, 'd', solidD);
      patchAttr(gapPath, 'd', gapD);

      // X-axis ticks & vertical grid lines
      while (vGridGroup.firstChild) vGridGroup.removeChild(vGridGroup.firstChild);
      while (xAxisEl.firstChild) xAxisEl.removeChild(xAxisEl.firstChild);
      tickElsByIdx = new Map();

      if (slots.length > 0) {
        const tickIndices = computeEffTickIndices(slots);
        for (let i = 0; i < tickIndices.length; i += 1) {
          const tIdx = tickIndices[i];
          const pt = pts[tIdx];
          const slot = slots[tIdx];
          if (!pt || !slot) continue;

          if (i > 0 && i < tickIndices.length - 1) {
            const vLine = document.createElementNS(SVG_NS, 'line');
            vLine.setAttribute('x1', pt.x.toFixed(1));
            vLine.setAttribute('y1', '16');
            vLine.setAttribute('x2', pt.x.toFixed(1));
            vLine.setAttribute('y2', String(BOTTOM_Y));
            vGridGroup.appendChild(vLine);
          }

          const isFirst = !isSingle && i === 0;
          const isLast = !isSingle && i === tickIndices.length - 1;
          const pct = isFirst ? 0 : isLast ? 100 : (pt.x / viewW) * 100;
          const tickEl = h('span', {
            className: `trend-x-tick text-mono${isFirst ? ' is-start' : isLast ? ' is-end' : ''}`,
            text: slot.label || '',
            title: slot.fullLabel || slot.label || '',
          });
          patchStyleVar(tickEl, '--tick-x', `${pct.toFixed(2)}%`);
          tickEl.onclick = () => showHoverAtIndex(tIdx);
          xAxisEl.appendChild(tickEl);
          tickElsByIdx.set(tIdx, tickEl);
        }
      }
    }

    if (hoveredIdx >= slots.length) {
      clearHover();
    } else if (hoveredIdx >= 0 && !tooltipEl.hasAttribute('hidden')) {
      showHoverAtIndex(hoveredIdx);
    }
  }

  return { el: chartWrap, update, destroy };
}
