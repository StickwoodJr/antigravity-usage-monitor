/**
 * @fileoverview 多对话配额效率对比折线图组件 (MultiEfficiencyChart).
 *
 * 在同一 SVG 坐标系内叠加渲染 1–12 条对话的逐回合配额效率曲线：
 * - 支持 `score` (0–100)、`yield` (turns / 1% 5h)、`waste` (浪费占比 %) 3 种镜头；
 * - 支持 `turn` (按 Turn 1..N 对齐) 与 `timeline` (按相对分钟偏移对齐，>25m 闲置使用虚线桥接) 2 种 X 轴；
 * - 支持多序列悬停联动十字准星与单条曲线 solo 高亮。
 */

import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { formatTokensPrecise } from '../../core/formatters.js';
import { SVG_NS } from '../../icons/SvgIcon.js';
import { t } from '../../i18n/index.js';
import {
  isEfficiencyProjectItem,
  matchesEfficiencyProjectItem,
} from '../../store/uiStore.js';
import {
  buildEffSmoothSplinePath,
  formatEffQuotaBurnShort,
  readEffSlotLensValue,
  resolveEffWasteCauseLabel,
} from './EfficiencyLineChart.js';

let multiEffChartUid = 0;

function pad2(n) {
  return String(Math.max(0, Math.floor(Number(n) || 0))).padStart(2, '0');
}

function formatAbsoluteTimelineTick(ms, spanMs, sameDay, includeYear) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '--';
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  const day = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const mm = pad2(d.getMinutes());
  if (spanMs <= 24 * 3600 * 1000 && sameDay) {
    return `${hh}:${mm}`;
  }
  if (spanMs <= 72 * 3600 * 1000) {
    return `${m}/${day} ${hh}:00`;
  }
  if (includeYear || spanMs > 90 * 24 * 3600 * 1000) {
    return `${y}/${m}/${day}`;
  }
  return `${m}/${day}`;
}

function formatAbsoluteTooltipClock(ms, includeYear = false) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '--';
  const datePart = includeYear
    ? `${d.getFullYear()}/${d.getMonth() + 1}/${pad2(d.getDate())}`
    : `${d.getMonth() + 1}/${pad2(d.getDate())}`;
  return `${datePart} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function findMatchingSeriesForItem(item, seriesById, seriesList) {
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
    for (let i = 0; i < seriesList.length; i += 1) {
      const s = seriesList[i];
      if (s?.kind === 'project' && matchesEfficiencyProjectItem(item, s)) {
        return s;
      }
    }
  }
  return null;
}

function formatMultiLensValue(val, lens) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return '--';
  const n = Number(val);
  if (lens === 'yield') return n >= 10 ? n.toFixed(1) : n.toFixed(2);
  if (lens === 'waste') return `${n.toFixed(1)}%`;
  return String(Math.round(n));
}

function formatShortContext(tokens) {
  const n = Number(tokens || 0);
  if (!(n > 0)) return '--';
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return formatTokensPrecise(n);
}

/**
 * 构建多对话配额效率对比图实例。
 */
export function createMultiEfficiencyChart() {
  const DEFAULT_VIEW_W = 680;
  const VIEW_H = 264;
  const PAD_TOP = 18;
  const PAD_RIGHT = 18;
  const PAD_BOTTOM = 30;
  const PAD_LEFT = 42;

  multiEffChartUid += 1;
  const uid = `ag-meff-${multiEffChartUid}`;

  let viewW = DEFAULT_VIEW_W;
  let lastState = null;
  let hoveredSeriesId = '';
  let activeXAnchor = null;

  const svgEl = document.createElementNS(SVG_NS, 'svg');
  patchAttr(svgEl, 'class', 'eff-line-svg eff-multi-svg');
  patchAttr(svgEl, 'viewBox', `0 0 ${viewW} ${VIEW_H}`);
  patchAttr(svgEl, 'preserveAspectRatio', 'xMidYMid meet');

  const defsEl = document.createElementNS(SVG_NS, 'defs');
  const gridGroup = document.createElementNS(SVG_NS, 'g');
  const seriesRootGroup = document.createElementNS(SVG_NS, 'g');
  const axisGroup = document.createElementNS(SVG_NS, 'g');
  const cursorLine = document.createElementNS(SVG_NS, 'line');
  patchAttr(cursorLine, 'class', 'eff-cursor-line');
  patchAttr(cursorLine, 'visibility', 'hidden');
  const dotsOverlayGroup = document.createElementNS(SVG_NS, 'g');
  const hitRect = document.createElementNS(SVG_NS, 'rect');
  patchAttr(hitRect, 'fill', 'transparent');
  patchAttr(hitRect, 'class', 'eff-multi-hit');

  svgEl.appendChild(defsEl);
  svgEl.appendChild(gridGroup);
  svgEl.appendChild(seriesRootGroup);
  svgEl.appendChild(axisGroup);
  svgEl.appendChild(cursorLine);
  svgEl.appendChild(dotsOverlayGroup);
  svgEl.appendChild(hitRect);

  const tooltipHeaderEl = h('div', { className: 'eff-multi-tip-head text-mono' });
  const tooltipListEl = h('div', { className: 'eff-multi-tip-list' });
  const tooltipEl = h('div', { className: 'eff-tooltip eff-multi-tooltip', hidden: true }, [
    tooltipHeaderEl,
    tooltipListEl,
  ]);

  const stageEl = h('div', { className: 'eff-line-stage eff-multi-stage' }, [
    svgEl,
    tooltipEl,
  ]);

  const seriesGroupsMap = new Map();
  let plotState = null;

  function applyHoverEmphasis() {
    for (const [cid, groupEl] of seriesGroupsMap.entries()) {
      const isDimmed = Boolean(hoveredSeriesId) && cid !== hoveredSeriesId;
      const isSolo = Boolean(hoveredSeriesId) && cid === hoveredSeriesId;
      patchClasses(groupEl, { 'is-dimmed': isDimmed, 'is-solo': isSolo });
    }
  }

  function clearChildren(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function hideHover() {
    activeXAnchor = null;
    patchAttr(cursorLine, 'visibility', 'hidden');
    clearChildren(dotsOverlayGroup);
    patchAttr(tooltipEl, 'hidden', true);
  }

  function renderAtPlotX(relSvgX, clientX = null) {
    if (!plotState || plotState.plottedSeries.length === 0) {
      hideHover();
      return;
    }

    // Snap X to nearest point across plotted curves
    let bestPt = null;
    let bestDist = Infinity;
    for (let sIdx = 0; sIdx < plotState.plottedSeries.length; sIdx += 1) {
      const ps = plotState.plottedSeries[sIdx];
      for (let pIdx = 0; pIdx < ps.points.length; pIdx += 1) {
        const pt = ps.points[pIdx];
        const dist = Math.abs(pt.x - relSvgX);
        if (dist < bestDist) {
          bestDist = dist;
          bestPt = pt;
        }
      }
    }
    if (!bestPt) {
      hideHover();
      return;
    }

    const snapX = bestPt.x;
    activeXAnchor = snapX;

    patchAttr(cursorLine, 'x1', snapX.toFixed(1));
    patchAttr(cursorLine, 'x2', snapX.toFixed(1));
    patchAttr(cursorLine, 'y1', String(PAD_TOP));
    patchAttr(cursorLine, 'y2', String(VIEW_H - PAD_BOTTOM));
    patchAttr(cursorLine, 'visibility', 'visible');

    clearChildren(dotsOverlayGroup);
    clearChildren(tooltipListEl);

    const align = plotState.align;
    const lens = plotState.lens;
    const matchedRows = [];

    for (let sIdx = 0; sIdx < plotState.plottedSeries.length; sIdx += 1) {
      const ps = plotState.plottedSeries[sIdx];
      let nearest = null;
      let minDx = Infinity;
      for (let pIdx = 0; pIdx < ps.points.length; pIdx += 1) {
        const pt = ps.points[pIdx];
        const dx = Math.abs(pt.x - snapX);
        if (dx < minDx) {
          minDx = dx;
          nearest = pt;
        }
      }
      if (
        !nearest ||
        ((align === 'turn' || plotState.useAbsoluteTime) && minDx > plotState.plotW * 0.14)
      ) {
        continue;
      }

      const ring = document.createElementNS(SVG_NS, 'circle');
      patchAttr(ring, 'cx', nearest.x.toFixed(1));
      patchAttr(ring, 'cy', nearest.y.toFixed(1));
      patchAttr(ring, 'r', '5.5');
      patchAttr(ring, 'fill', ps.color);
      patchAttr(ring, 'fill-opacity', '0.24');
      dotsOverlayGroup.appendChild(ring);

      const dot = document.createElementNS(SVG_NS, 'circle');
      patchAttr(dot, 'cx', nearest.x.toFixed(1));
      patchAttr(dot, 'cy', nearest.y.toFixed(1));
      patchAttr(dot, 'r', '3.5');
      patchAttr(dot, 'fill', ps.color);
      patchAttr(dot, 'stroke', '#0f131a');
      patchAttr(dot, 'stroke-width', '1.5');
      dotsOverlayGroup.appendChild(dot);

      matchedRows.push({ ps, pt: nearest });
    }

    if (matchedRows.length === 0) {
      hideHover();
      return;
    }

    const leadRow =
      matchedRows.find((r) => Math.abs(r.pt.x - snapX) < 0.5) || matchedRows[0];
    const lead = leadRow.pt.raw;
    let headText = '';
    if (leadRow.ps.kind === 'project' || lead.pointLabel) {
      headText = lead.pointLabel || lead.timeLabel || `Point ${lead.turn}`;
    } else if (align === 'timeline') {
      headText =
        plotState.useAbsoluteTime && Number(lead.createdAtMs) > 0
          ? `Turn ${lead.turn} · ${formatAbsoluteTooltipClock(lead.createdAtMs, plotState.includeYear)}`
          : t('eff.compareTurnTooltipLabel', {
              turn: lead.turn,
              time: lead.timeLabel || '--',
              min: lead.minuteOffset ?? 0,
            });
    } else {
      headText = `Turn ${lead.turn} · ${lead.timeLabel || `+${lead.minuteOffset ?? 0}m`}`;
    }
    patchText(tooltipHeaderEl, headText);

    for (let i = 0; i < matchedRows.length; i += 1) {
      const { ps, pt } = matchedRows[i];
      const raw = pt.raw;
      const wasteLabel = raw.topWasteCause?.key
        ? resolveEffWasteCauseLabel(raw.topWasteCause.key)
        : '';
      const subParts = [];
      if (
        ps.kind === 'project' &&
        matchedRows.length > 1 &&
        raw.pointLabel &&
        raw.pointLabel !== headText
      ) {
        subParts.push(raw.timeLabel || raw.pointLabel);
      }
      subParts.push(`${t('eff.ctxShort')} ${formatShortContext(raw.contextTokens)}`);
      subParts.push(`${t('eff.cacheShort')} ${Math.round(Number(raw.cacheHitPct || 0))}%`);
      subParts.push(formatEffQuotaBurnShort(raw));

      const row = h('div', { className: 'eff-multi-tip-item' }, [
        h('div', { className: 'eff-multi-tip-main' }, [
          h('span', {
            className: 'eff-multi-tip-swatch',
            style: `background:${ps.color};`,
          }),
          h('span', { className: 'eff-multi-tip-name', text: ps.title }),
          ...(ps.kind === 'project'
            ? [
                h('span', {
                  className: 'eff-cmp-kind-badge is-compact',
                  text: t('eff.compareProjectBadge'),
                }),
              ]
            : []),
          h('strong', {
            className: 'eff-multi-tip-val text-mono',
            style: `color:${ps.color};`,
            text: formatMultiLensValue(pt.value, lens),
          }),
        ]),
        h('div', {
          className: 'eff-multi-tip-sub text-mono',
          text: subParts.join(' · '),
        }),
        ...(wasteLabel
          ? [
              h('div', {
                className: 'eff-multi-tip-waste',
                text: t('eff.compareWasteEvent', { cause: wasteLabel }),
              }),
            ]
          : []),
      ]);
      tooltipListEl.appendChild(row);
    }

    patchAttr(tooltipEl, 'hidden', false);

    // Clamp horizontally within stage
    const stageRect = stageEl.getBoundingClientRect ? stageEl.getBoundingClientRect() : null;
    if (stageRect && stageRect.width > 0) {
      const ratio = snapX / Math.max(1, viewW);
      const measuredW = Number(tooltipEl.offsetWidth || 0);
      const tipW =
        measuredW > 0
          ? Math.min(measuredW, Math.max(120, stageRect.width - 12))
          : Math.min(260, Math.max(160, stageRect.width - 12));
      let px = ratio * stageRect.width + 14;
      if (px + tipW > stageRect.width - 6) {
        px = ratio * stageRect.width - tipW - 14;
      }
      px = Math.max(6, Math.min(Math.max(6, stageRect.width - tipW - 6), px));
      tooltipEl.style.left = `${Math.round(px)}px`;
      tooltipEl.style.top = '10px';
    } else if (clientX !== null) {
      tooltipEl.style.left = '16px';
      tooltipEl.style.top = '10px';
    }
  }

  function redraw() {
    if (!lastState || typeof document === 'undefined') return;
    const {
      seriesList = [],
      enabledItems = [],
      lens = 'score',
      align = 'turn',
    } = lastState;

    const plotW = Math.max(120, viewW - PAD_LEFT - PAD_RIGHT);
    const plotH = Math.max(110, VIEW_H - PAD_TOP - PAD_BOTTOM);

    patchAttr(svgEl, 'viewBox', `0 0 ${viewW} ${VIEW_H}`);
    patchAttr(hitRect, 'x', String(PAD_LEFT));
    patchAttr(hitRect, 'y', String(PAD_TOP));
    patchAttr(hitRect, 'width', String(plotW));
    patchAttr(hitRect, 'height', String(plotH));

    clearChildren(defsEl);
    clearChildren(gridGroup);
    clearChildren(seriesRootGroup);
    clearChildren(axisGroup);
    seriesGroupsMap.clear();
    hideHover();

    const seriesById = new Map();
    for (let i = 0; i < seriesList.length; i += 1) {
      const s = seriesList[i];
      if (!s || typeof s !== 'object') continue;
      if (s.id) seriesById.set(String(s.id).toLowerCase(), s);
      if (s.cascadeId) seriesById.set(String(s.cascadeId).toLowerCase(), s);
      if (s.kind === 'project') {
        if (s.projectKey) seriesById.set(`project:${String(s.projectKey).toLowerCase()}`, s);
        if (s.workspaceKey) seriesById.set(`project:${String(s.workspaceKey).toLowerCase()}`, s);
      }
    }

    const activeSeries = [];
    for (let i = 0; i < enabledItems.length; i += 1) {
      const item = enabledItems[i];
      if (!item?.enabled) continue;
      const match = findMatchingSeriesForItem(item, seriesById, seriesList);
      if (!match || !Array.isArray(match.turns) || match.turns.length === 0) continue;
      activeSeries.push({
        id: item.id,
        kind: match.kind || (isEfficiencyProjectItem(item) ? 'project' : 'conversation'),
        granularity: String(match.granularity || ''),
        title: item.title || match.title || item.id,
        color: item.color || '#10b981',
        turns: match.turns,
      });
    }

    // Determine domain
    let yMin = 0;
    let yMax = 100;
    if (lens === 'yield') {
      let maxY = 1.5;
      for (const s of activeSeries) {
        for (const tr of s.turns) {
          const val = readEffSlotLensValue(tr, 'yield');
          if (val !== null && val > maxY) maxY = val;
        }
      }
      yMax = Math.ceil(maxY * 1.18 * 10) / 10;
    } else if (lens === 'waste') {
      let maxW = 24;
      for (const s of activeSeries) {
        for (const tr of s.turns) {
          const val = readEffSlotLensValue(tr, 'waste');
          if (val !== null && val > maxW) maxW = val;
        }
      }
      yMax = Math.min(100, Math.ceil(maxW * 1.25));
    }

    const hasProjectSeries = activeSeries.some((s) => s.kind === 'project');
    let minTimeMs = Infinity;
    let maxTimeMs = 0;
    for (const s of activeSeries) {
      for (const tr of s.turns) {
        const tMs = Number(tr?.createdAtMs || 0);
        if (tMs > 0) {
          if (tMs < minTimeMs) minTimeMs = tMs;
          if (tMs > maxTimeMs) maxTimeMs = tMs;
        }
      }
    }
    const hasValidTimestamps = Number.isFinite(minTimeMs) && maxTimeMs > 0;
    const timeSpanMs =
      hasValidTimestamps && maxTimeMs > minTimeMs ? maxTimeMs - minTimeMs : 0;
    const useAbsoluteTime =
      align === 'timeline' &&
      hasValidTimestamps &&
      (hasProjectSeries || timeSpanMs > 12 * 3600 * 1000);
    const minDateObj = hasValidTimestamps ? new Date(minTimeMs) : null;
    const maxDateObj = hasValidTimestamps ? new Date(maxTimeMs) : null;
    const sameDay = Boolean(
      minDateObj &&
        maxDateObj &&
        minDateObj.getFullYear() === maxDateObj.getFullYear() &&
        minDateObj.getMonth() === maxDateObj.getMonth() &&
        minDateObj.getDate() === maxDateObj.getDate()
    );
    const includeYear = Boolean(
      minDateObj && maxDateObj && minDateObj.getFullYear() !== maxDateObj.getFullYear()
    );

    let xMax = 1;
    if (align === 'timeline') {
      for (const s of activeSeries) {
        const lastMin = Number(s.turns[s.turns.length - 1]?.minuteOffset || 0);
        if (lastMin > xMax) xMax = lastMin;
      }
    } else {
      for (const s of activeSeries) {
        if (s.turns.length > xMax) xMax = s.turns.length;
      }
    }

    const toY = (val) => {
      const norm = (val - yMin) / Math.max(1e-6, yMax - yMin);
      return PAD_TOP + plotH - Math.max(0, Math.min(1, norm)) * plotH;
    };

    const toX = (turnObj) => {
      if (align === 'timeline') {
        if (useAbsoluteTime) {
          if (timeSpanMs <= 0) return PAD_LEFT + plotW * 0.5;
          const rawMs = Number(turnObj.createdAtMs || 0);
          const effMs =
            rawMs > 0 ? rawMs : minTimeMs + Math.max(0, Number(turnObj.minuteOffset || 0)) * 60_000;
          const ratio = Math.max(0, Math.min(1, (effMs - minTimeMs) / timeSpanMs));
          return PAD_LEFT + ratio * plotW;
        }
        const m = Math.max(0, Number(turnObj.minuteOffset || 0));
        return PAD_LEFT + (m / Math.max(1, xMax)) * plotW;
      }
      const denom = Math.max(1, xMax - 1);
      const tIdx = Math.max(0, Number(turnObj.turn || 1) - 1);
      return xMax <= 1 ? PAD_LEFT + plotW * 0.5 : PAD_LEFT + (tIdx / denom) * plotW;
    };

    // Gridlines + Y labels
    const yTicks =
      lens === 'score'
        ? [0, 25, 50, 75, 100]
        : [0, yMax * 0.25, yMax * 0.5, yMax * 0.75, yMax];

    for (let i = 0; i < yTicks.length; i += 1) {
      const val = yTicks[i];
      const py = toY(val);
      const line = document.createElementNS(SVG_NS, 'line');
      patchAttr(line, 'x1', String(PAD_LEFT));
      patchAttr(line, 'x2', String(PAD_LEFT + plotW));
      patchAttr(line, 'y1', py.toFixed(1));
      patchAttr(line, 'y2', py.toFixed(1));
      patchAttr(line, 'class', i === 0 ? 'eff-axis-base' : 'eff-grid-line');
      gridGroup.appendChild(line);

      const lbl = document.createElementNS(SVG_NS, 'text');
      patchAttr(lbl, 'x', String(PAD_LEFT - 7));
      patchAttr(lbl, 'y', (py + 3.5).toFixed(1));
      patchAttr(lbl, 'text-anchor', 'end');
      patchAttr(lbl, 'class', 'eff-axis-label');
      lbl.textContent =
        lens === 'yield'
          ? Number(val).toFixed(1)
          : lens === 'waste'
            ? `${Math.round(val)}%`
            : String(Math.round(val));
      axisGroup.appendChild(lbl);
    }

    // 30d median baseline in score lens
    if (lens === 'score') {
      const medY = toY(50);
      const medLine = document.createElementNS(SVG_NS, 'line');
      patchAttr(medLine, 'x1', String(PAD_LEFT));
      patchAttr(medLine, 'x2', String(PAD_LEFT + plotW));
      patchAttr(medLine, 'y1', medY.toFixed(1));
      patchAttr(medLine, 'y2', medY.toFixed(1));
      patchAttr(medLine, 'class', 'eff-baseline-line');
      gridGroup.appendChild(medLine);

      const medTxt = document.createElementNS(SVG_NS, 'text');
      patchAttr(medTxt, 'x', String(PAD_LEFT + plotW - 4));
      patchAttr(medTxt, 'y', (medY - 5).toFixed(1));
      patchAttr(medTxt, 'text-anchor', 'end');
      patchAttr(medTxt, 'class', 'eff-baseline-label');
      medTxt.textContent = t('eff.compareBaseline');
      axisGroup.appendChild(medTxt);
    }

    // X axis labels
    const allBucketedProjects =
      align === 'turn' &&
      activeSeries.length > 0 &&
      activeSeries.every(
        (s) => s.kind === 'project' && s.granularity && s.granularity !== 'turn'
      );
    let longestProjectSeries = null;
    if (allBucketedProjects) {
      for (const s of activeSeries) {
        if (!longestProjectSeries || s.turns.length > longestProjectSeries.turns.length) {
          longestProjectSeries = s;
        }
      }
    }

    const singleAbsoluteTick = useAbsoluteTime && timeSpanMs <= 0;
    const xSteps = singleAbsoluteTick
      ? 1
      : Math.min(6, Math.max(2, align === 'timeline' ? 6 : xMax));
    for (let i = 0; i < xSteps; i += 1) {
      const ratio = xSteps === 1 ? 0.5 : i / (xSteps - 1);
      const px = PAD_LEFT + ratio * plotW;
      const lbl = document.createElementNS(SVG_NS, 'text');
      patchAttr(lbl, 'x', px.toFixed(1));
      patchAttr(lbl, 'y', String(VIEW_H - 8));
      patchAttr(
        lbl,
        'text-anchor',
        xSteps === 1 ? 'middle' : i === 0 ? 'start' : i === xSteps - 1 ? 'end' : 'middle'
      );
      patchAttr(lbl, 'class', 'eff-axis-label');
      if (align === 'timeline') {
        if (useAbsoluteTime) {
          const tickMs = singleAbsoluteTick ? minTimeMs : minTimeMs + ratio * timeSpanMs;
          lbl.textContent = formatAbsoluteTimelineTick(tickMs, timeSpanMs, sameDay, includeYear);
        } else {
          lbl.textContent = `+${Math.round(ratio * xMax)}m`;
        }
      } else if (allBucketedProjects && longestProjectSeries) {
        const idx =
          xMax <= 1
            ? 0
            : Math.min(
                longestProjectSeries.turns.length - 1,
                Math.max(0, Math.round(ratio * (xMax - 1)))
              );
        lbl.textContent =
          longestProjectSeries.turns[idx]?.timeLabel || `T${idx + 1}`;
      } else {
        const turnNum = xMax <= 1 ? 1 : Math.round(1 + ratio * (xMax - 1));
        lbl.textContent = `T${turnNum}`;
      }
      axisGroup.appendChild(lbl);
    }

    const areaMaxOpacity = activeSeries.length <= 1 ? '0.2' : '0.06';
    const plottedSeries = [];

    for (let sIdx = 0; sIdx < activeSeries.length; sIdx += 1) {
      const s = activeSeries[sIdx];
      const gradId = `${uid}-grad-${sIdx}`;
      const grad = document.createElementNS(SVG_NS, 'linearGradient');
      patchAttr(grad, 'id', gradId);
      patchAttr(grad, 'x1', '0');
      patchAttr(grad, 'y1', '0');
      patchAttr(grad, 'x2', '0');
      patchAttr(grad, 'y2', '1');
      const stop1 = document.createElementNS(SVG_NS, 'stop');
      patchAttr(stop1, 'offset', '0%');
      patchAttr(stop1, 'stop-color', s.color);
      patchAttr(stop1, 'stop-opacity', areaMaxOpacity);
      const stop2 = document.createElementNS(SVG_NS, 'stop');
      patchAttr(stop2, 'offset', '100%');
      patchAttr(stop2, 'stop-color', s.color);
      patchAttr(stop2, 'stop-opacity', '0');
      grad.appendChild(stop1);
      grad.appendChild(stop2);
      defsEl.appendChild(grad);

      const gEl = document.createElementNS(SVG_NS, 'g');
      patchAttr(gEl, 'class', 'series-group eff-multi-series');
      patchAttr(gEl, 'data-cascade-id', s.id);

      const pts = [];
      for (let i = 0; i < s.turns.length; i += 1) {
        const raw = s.turns[i];
        const val = readEffSlotLensValue(raw, lens);
        if (val === null) continue;
        pts.push({
          x: toX(raw),
          y: toY(val),
          value: val,
          raw,
        });
      }

      if (pts.length > 0) {
        // Split contiguous runs across idle gaps when timeline-aligned
        const absGapThresholdMs =
          s.granularity === 'day'
            ? 2.5 * 24 * 3600 * 1000
            : s.granularity === 'hour'
              ? 6 * 3600 * 1000
              : Math.max(25 * 60_000, timeSpanMs * 0.14);
        const runs = [];
        let currentRun = [pts[0]];
        for (let i = 1; i < pts.length; i += 1) {
          let isIdleGap = false;
          if (align === 'timeline') {
            if (useAbsoluteTime) {
              const prevMs = Number(pts[i - 1].raw.createdAtMs || 0);
              const curMs = Number(pts[i].raw.createdAtMs || 0);
              if (prevMs > 0 && curMs > prevMs && curMs - prevMs > absGapThresholdMs) {
                isIdleGap = true;
              }
            } else {
              const prevMin = Number(pts[i - 1].raw.minuteOffset || 0);
              const curMin = Number(pts[i].raw.minuteOffset || 0);
              if (curMin - prevMin > 25) {
                isIdleGap = true;
              }
            }
          }
          if (isIdleGap) {
            runs.push(currentRun);
            currentRun = [pts[i]];
          } else {
            currentRun.push(pts[i]);
          }
        }
        runs.push(currentRun);

        // Area under full continuous polyline for soft tint
        const fullSpline = buildEffSmoothSplinePath(pts);
        if (pts.length >= 2) {
          const areaPath = document.createElementNS(SVG_NS, 'path');
          const bottomY = (PAD_TOP + plotH).toFixed(1);
          patchAttr(
            areaPath,
            'd',
            `${fullSpline} L ${pts[pts.length - 1].x.toFixed(1)} ${bottomY} L ${pts[0].x.toFixed(1)} ${bottomY} Z`
          );
          patchAttr(areaPath, 'fill', `url(#${gradId})`);
          gEl.appendChild(areaPath);
        }

        // Bridges across idle gaps
        for (let r = 0; r < runs.length - 1; r += 1) {
          const a = runs[r][runs[r].length - 1];
          const b = runs[r + 1][0];
          const bridge = document.createElementNS(SVG_NS, 'line');
          patchAttr(bridge, 'x1', a.x.toFixed(1));
          patchAttr(bridge, 'y1', a.y.toFixed(1));
          patchAttr(bridge, 'x2', b.x.toFixed(1));
          patchAttr(bridge, 'y2', b.y.toFixed(1));
          patchAttr(bridge, 'stroke', s.color);
          patchAttr(bridge, 'stroke-opacity', '0.4');
          patchAttr(bridge, 'stroke-width', '1.5');
          patchAttr(bridge, 'stroke-dasharray', '4 4');
          gEl.appendChild(bridge);
        }

        // Active strokes
        for (let r = 0; r < runs.length; r += 1) {
          const runPts = runs[r];
          if (runPts.length >= 2) {
            const pathEl = document.createElementNS(SVG_NS, 'path');
            patchAttr(pathEl, 'd', buildEffSmoothSplinePath(runPts));
            patchAttr(pathEl, 'fill', 'none');
            patchAttr(pathEl, 'stroke', s.color);
            patchAttr(pathEl, 'stroke-width', '2.1');
            patchAttr(pathEl, 'stroke-linecap', 'round');
            patchAttr(pathEl, 'stroke-linejoin', 'round');
            patchAttr(pathEl, 'class', 'eff-multi-stroke');
            gEl.appendChild(pathEl);
          }
        }

        // Subtle vertex markers
        for (let p = 0; p < pts.length; p += 1) {
          const pt = pts[p];
          const isTerminal = p === pts.length - 1;
          const dot = document.createElementNS(SVG_NS, 'circle');
          patchAttr(dot, 'cx', pt.x.toFixed(1));
          patchAttr(dot, 'cy', pt.y.toFixed(1));
          patchAttr(dot, 'r', isTerminal ? '3.2' : '2.1');
          patchAttr(dot, 'fill', isTerminal ? s.color : '#10141c');
          patchAttr(dot, 'stroke', s.color);
          patchAttr(dot, 'stroke-width', '1.5');
          gEl.appendChild(dot);
        }

        plottedSeries.push({
          id: s.id,
          kind: s.kind,
          granularity: s.granularity,
          title: s.title,
          color: s.color,
          points: pts,
        });
      }

      seriesRootGroup.appendChild(gEl);
      seriesGroupsMap.set(String(s.id || '').toLowerCase(), gEl);
    }

    plotState = {
      plottedSeries,
      lens,
      align,
      useAbsoluteTime,
      includeYear,
      plotW,
      plotH,
    };

    applyHoverEmphasis();
  }

  function handlePointerMove(e) {
    if (!plotState || plotState.plottedSeries.length === 0) return;
    const rect = svgEl.getBoundingClientRect ? svgEl.getBoundingClientRect() : null;
    if (!rect || !(rect.width > 0)) return;
    const relX = ((e.clientX - rect.left) / rect.width) * viewW;
    renderAtPlotX(relX, e.clientX);
  }

  hitRect.addEventListener('mousemove', handlePointerMove);
  hitRect.addEventListener('mouseleave', hideHover);

  let resizeObs = null;
  if (typeof window !== 'undefined' && typeof window.ResizeObserver === 'function') {
    resizeObs = new window.ResizeObserver((entries) => {
      const w = entries?.[0]?.contentRect?.width;
      if (w && w >= 180) {
        const rounded = Math.round(w);
        if (Math.abs(rounded - viewW) >= 8) {
          viewW = rounded;
          redraw();
        }
      }
    });
    resizeObs.observe(stageEl);
  }

  return {
    el: stageEl,
    update(nextState) {
      lastState = nextState || {};
      hoveredSeriesId = String(lastState.hoveredId || '').trim().toLowerCase();
      redraw();
    },
    setHoveredId(rawId) {
      hoveredSeriesId = String(rawId || '').trim().toLowerCase();
      applyHoverEmphasis();
    },
    destroy() {
      hitRect.removeEventListener('mousemove', handlePointerMove);
      hitRect.removeEventListener('mouseleave', hideHover);
      resizeObs?.disconnect?.();
      resizeObs = null;
    },
  };
}
