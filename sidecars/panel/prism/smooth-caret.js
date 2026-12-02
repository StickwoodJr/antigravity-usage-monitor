/* Ported from Obsidian Prism (RMvdesi/obsidian-prism), GPL-3.0-only.
 * Modified on 2026-11-26 for antigravity-usage-monitor.
 */
// Obsidian Prism — FastDOM Smooth Typing Caret Engine
// Extracted from ui-runtime.js: separates measure & mutate phases with zero forced layout reflow.

(function (root) {
  'use strict';
  const G = root || (typeof globalThis !== 'undefined' ? globalThis : window);
  if (!G) return;

  function snapDevicePx(value, dpr = 1) {
    const v = Number(value) || 0;
    const d = Number.isFinite(Number(dpr)) && Number(dpr) > 0 ? Math.min(4, Number(dpr)) : 1;
    return +(Math.round(v * d) / d).toFixed(3);
  }

  function createSmoothCaretController({ isDestroyed, isEnabled, setAttrIfChanged, runGuardedMut }) {
    let caretTypingTimer = null;
    let caretRaf = 0;
    let pendingCaretTyping = false;
    let pendingCaretRefreshMetrics = false;
    let pendingCaretScroll = false;
    let editorMetricsEpoch = 1;
    let cachedEditors = [];
    let lastEditorScanAt = 0;
    const editorMetricsCache = new WeakMap();
    let emptyCaretProbeCache = new WeakMap();
    let hostRectCache = new WeakMap();
    const caretPrevState = new WeakMap();
    const caretNodeCache = new WeakMap();
    const selectionSigCache = new WeakMap();
    const editorObservers = new Map();
    const observedHosts = new Set();
    let hostResizeObserver = null;

    function ensureHostResizeObserver(host, ed) {
      if (!host || typeof ResizeObserver !== 'function') return;
      if (!hostResizeObserver) {
        try {
          hostResizeObserver = new ResizeObserver((entries) => {
            for (let i = 0; i < entries.length; i += 1) {
              const t = entries[i]?.target;
              if (t) {
                hostRectCache.delete(t);
                if (t.parentElement) hostRectCache.delete(t.parentElement);
              }
            }
          });
        } catch {
          hostResizeObserver = null;
        }
      }
      if (hostResizeObserver) {
        if (!observedHosts.has(host)) {
          try {
            hostResizeObserver.observe(host);
            observedHosts.add(host);
          } catch {}
        }
        if (ed && ed !== host && !observedHosts.has(ed)) {
          try {
            hostResizeObserver.observe(ed);
            observedHosts.add(ed);
          } catch {}
        }
      }
    }

    function disconnectEditorObservers() {
      for (const mo of editorObservers.values()) {
        try { mo.disconnect(); } catch {}
      }
      editorObservers.clear();
      if (hostResizeObserver) {
        try { hostResizeObserver.disconnect(); } catch {}
        hostResizeObserver = null;
      }
      observedHosts.clear();
    }

    function ensureEditorObserver(ed) {
      if (!ed || typeof MutationObserver !== 'function') return;
      if (editorObservers.has(ed)) return;
      try {
        const mo = new MutationObserver(() => {
          if (isDestroyed() || !isEnabled() || caretRaf) return;
          if (typeof document !== 'undefined') {
            const ae = document.activeElement;
            const focused = ae === ed || Boolean(ae && ed.contains && ed.contains(ae));
            if (!focused && !ed.hasAttribute?.('data-ag-cs-smooth-caret')) return;
          }
          queue(false, false, false);
        });
        mo.observe(ed, { childList: true, characterData: true, subtree: true });
        editorObservers.set(ed, mo);
      } catch {}
    }

    function teardown() {
      disconnectEditorObservers();
      if (caretTypingTimer) {
        clearTimeout(caretTypingTimer);
        caretTypingTimer = null;
      }
      if (caretRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(caretRaf);
        caretRaf = 0;
      }
      pendingCaretTyping = false;
      pendingCaretRefreshMetrics = false;
      pendingCaretScroll = false;
      cachedEditors = [];
      lastEditorScanAt = 0;
      if (typeof document === 'undefined') return;
      document.querySelectorAll('.ag-cs-smooth-caret').forEach((n) => n.remove());
      document.querySelectorAll('[data-ag-cs-smooth-caret]').forEach((n) => n.removeAttribute('data-ag-cs-smooth-caret'));
      document.querySelectorAll('[data-ag-cs-caret-host]').forEach((n) => n.removeAttribute('data-ag-cs-caret-host'));
    }

    function bumpMetricsEpoch() {
      editorMetricsEpoch += 1;
      lastEditorScanAt = 0;
      emptyCaretProbeCache = new WeakMap();
      hostRectCache = new WeakMap();
    }

    function getCachedEditorMetrics(ed, forceRefresh = false) {
      let rec = editorMetricsCache.get(ed);
      if (rec && !forceRefresh && rec.epoch === editorMetricsEpoch) return rec;
      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(ed) : null;
      const padL = parseFloat(cs?.paddingLeft || '8') || 8;
      const padT = parseFloat(cs?.paddingTop || '8') || 8;
      const fontSize = parseFloat(cs?.fontSize || '14') || 14;
      const lineH = parseFloat(cs?.lineHeight || '22') || fontSize * 1.5 || 22;
      const estGlyphH = Math.max(16, Math.min(24, Math.round(fontSize * 1.28)));
      const defaultH = Math.max(16, Math.min(28, lineH));
      const estEmptyTopOffset = padT + Math.max(0, Math.round((defaultH - estGlyphH) / 2));
      rec = { padL, padT, fontSize, lineH, estGlyphH, defaultH, estEmptyTopOffset, epoch: editorMetricsEpoch };
      editorMetricsCache.set(ed, rec);
      return rec;
    }

    function measureEditorCaretBox(ed, refreshMetrics = false, checkScroll = true, childCnt = 1, textSig = 0, preSel = undefined, preRange = undefined, knownNonScrollable = false) {
      if (!ed) return null;
      let _edRect = null;
      const getEdRect = () => (_edRect || (_edRect = ed.getBoundingClientRect()));
      const { padL, estGlyphH, estEmptyTopOffset } = getCachedEditorMetrics(ed, refreshMetrics);

      const checkScrollBounds = (box) => {
        if (!box || !box.collapsed) return box;
        if (!checkScroll && (knownNonScrollable || (childCnt <= 1 && textSig <= 80))) return box;
        if ((ed.scrollHeight || 0) > (ed.clientHeight || 0) + 2) {
          const er = getEdRect();
          if (er.height > 0 && (box.top < er.top - 4 || box.top + box.height > er.bottom + 6)) {
            return { collapsed: false };
          }
        }
        return box;
      };

      const cacheEmptyProbe = (boxRect) => {
        if (boxRect && boxRect.height > 0 && boxRect.height < 36) {
          const er = getEdRect();
          if (er.height > 0) {
            emptyCaretProbeCache.set(ed, {
              dx: boxRect.left - er.left,
              dy: boxRect.top - er.top,
              height: boxRect.height,
              epoch: editorMetricsEpoch,
            });
          }
        }
      };

      const sel = preSel !== undefined
        ? preSel
        : (typeof document !== 'undefined' && typeof document.getSelection === 'function' ? document.getSelection() : null);
      if (sel && sel.rangeCount > 0) {
        const range = preRange !== undefined ? preRange : (typeof sel.getRangeAt === 'function' ? sel.getRangeAt(0) : null);
        const isCol0 = range && typeof range.collapsed === 'boolean' ? range.collapsed : Boolean(sel.isCollapsed);
        if (!isCol0) return { collapsed: false };
        if (range && ed.contains && ed.contains(range.startContainer)) {
            const rects = typeof range.getClientRects === 'function' ? range.getClientRects() : [];
            const r0 =
              rects && rects.length > 0
                ? rects[rects.length - 1]
                : typeof range.getBoundingClientRect === 'function'
                ? range.getBoundingClientRect()
                : null;
            if (r0 && r0.height > 0 && (r0.left > 0 || r0.top > 0)) {
              return checkScrollBounds({ collapsed: true, left: r0.left, top: r0.top, height: r0.height });
            }

            const sc = range.startContainer;
            const so = range.startOffset;
            const isPositiveRect = (rect) => Boolean(rect && (rect.width > 0 || rect.height > 0) && (rect.left > 0 || rect.top > 0 || rect.right > 0));
            const getElemEdgeRect = (el, wantEnd) => {
              if (!el || el.nodeType !== 1 || el.nodeName === 'BR') return null;
              if (typeof el.getClientRects === 'function') {
                const cRects = el.getClientRects();
                if (cRects && cRects.length > 0) {
                  for (let idx = wantEnd ? cRects.length - 1 : 0; wantEnd ? idx >= 0 : idx < cRects.length; idx += wantEnd ? -1 : 1) {
                    if (isPositiveRect(cRects[idx])) return cRects[idx];
                  }
                }
              }
              if (typeof el.getBoundingClientRect === 'function') {
                const bRect = el.getBoundingClientRect();
                if (isPositiveRect(bRect)) return bRect;
              }
              return null;
            };
            const alignCaretHeight = (rect, left) => {
              const h = Math.min(estGlyphH, rect.height || estGlyphH);
              const top = rect.height > h ? rect.top + (rect.height - h) * 0.5 : rect.top;
              return checkScrollBounds({ collapsed: true, left, top, height: h });
            };
            if (sc?.nodeName === 'BR' && typeof sc.getBoundingClientRect === 'function') {
              const brRect = sc.getBoundingClientRect();
              if (brRect && brRect.height > 0 && (brRect.left > 0 || brRect.top > 0)) {
                if (!ed.textContent) cacheEmptyProbe(brRect);
                return checkScrollBounds({ collapsed: true, left: brRect.left, top: brRect.top, height: brRect.height });
              }
            }
            if (sc && sc.nodeType === 3) {
              const cleanTxt = (sc.nodeValue || '').replace(/\u200b/g, '');
              if (cleanTxt.length === 0) {
                let sib = sc.previousSibling;
                while (sib && sib.nodeType === 3 && !(sib.nodeValue || '').replace(/\u200b/g, '')) {
                  sib = sib.previousSibling;
                }
                const prevRect = getElemEdgeRect(sib, true);
                if (prevRect) return alignCaretHeight(prevRect, prevRect.right);
              }
            }
            if (sc && sc.nodeType === 1) {
              const childAt = sc.childNodes?.[so];
              if (childAt?.nodeName === 'BR' && typeof childAt.getBoundingClientRect === 'function') {
                const brRect = childAt.getBoundingClientRect();
                if (brRect && brRect.height > 0 && (brRect.left > 0 || brRect.top > 0)) {
                  if (sc.childNodes.length <= 1 && !ed.textContent) cacheEmptyProbe(brRect);
                  return checkScrollBounds({ collapsed: true, left: brRect.left, top: brRect.top, height: brRect.height });
                }
              }
              const childPrev = so > 0 ? sc.childNodes?.[so - 1] : null;
              if (childPrev?.nodeName === 'BR' && typeof childPrev.getBoundingClientRect === 'function') {
                const brRect = childPrev.getBoundingClientRect();
                if (brRect && brRect.height > 0 && (brRect.left > 0 || brRect.top > 0)) {
                  const isManagedEmptyLine =
                    (typeof childPrev.hasAttribute === 'function' && childPrev.hasAttribute('data-lexical-managed-linebreak')) ||
                    sc.childNodes.length === 1;
                  const scRect = typeof sc.getBoundingClientRect === 'function' ? sc.getBoundingClientRect() : null;
                  const lineLeft = scRect && scRect.left > 0 ? scRect.left : brRect.left;
                  const lineTop = isManagedEmptyLine ? brRect.top : brRect.bottom;
                  const box = { collapsed: true, left: lineLeft, top: lineTop, height: brRect.height };
                  if (isManagedEmptyLine && sc.childNodes.length <= 1 && !ed.textContent) cacheEmptyProbe(box);
                  return checkScrollBounds(box);
                }
              }
              if (childPrev) {
                let prevNode = childPrev;
                while (prevNode && prevNode.nodeType === 3 && !(prevNode.nodeValue || '').replace(/\u200b/g, '')) {
                  prevNode = prevNode.previousSibling;
                }
                if (prevNode && prevNode.nodeType === 1 && prevNode.nodeName !== 'BR') {
                  const prevRect = getElemEdgeRect(prevNode, true);
                  if (prevRect) return alignCaretHeight(prevRect, prevRect.right);
                } else if (prevNode && prevNode.nodeType === 3 && (prevNode.nodeValue || '').length > 0 && typeof document.createRange === 'function') {
                  try {
                    const tr = document.createRange();
                    const len = prevNode.nodeValue.length;
                    tr.setStart(prevNode, Math.max(0, len - 1));
                    tr.setEnd(prevNode, len);
                    const tRects = typeof tr.getClientRects === 'function' ? tr.getClientRects() : [];
                    const tr0 = tRects && tRects.length > 0 ? tRects[tRects.length - 1] : tr.getBoundingClientRect?.();
                    if (isPositiveRect(tr0)) return alignCaretHeight(tr0, tr0.right);
                  } catch {}
                }
              }
              if (childAt && childAt.nodeType === 1 && childAt.nodeName !== 'BR') {
                const nextRect = getElemEdgeRect(childAt, false);
                if (nextRect) return alignCaretHeight(nextRect, nextRect.left);
              }
              if (typeof sc.getBoundingClientRect === 'function' && sc !== ed) {
                const scRect = sc.getBoundingClientRect();
                if (scRect && (scRect.left > 0 || scRect.top > 0)) {
                  return checkScrollBounds({
                    collapsed: true,
                    left: scRect.left,
                    top: scRect.top,
                    height: Math.min(estGlyphH, scRect.height || estGlyphH),
                  });
                }
              }
            }
          }
      }

      const cached = emptyCaretProbeCache.get(ed);
      const edRect = getEdRect();
      if (cached && cached.epoch === editorMetricsEpoch) {
        return checkScrollBounds({
          collapsed: true,
          left: edRect.left + cached.dx,
          top: edRect.top + cached.dy,
          height: cached.height,
        });
      }

      return checkScrollBounds({
        collapsed: true,
        left: edRect.left + padL,
        top: edRect.top + estEmptyTopOffset,
        height: estGlyphH,
      });
    }

    function resolveComposerEditors(activeEl, refreshMetrics) {
      const now = Date.now();
      const activeIsEditable = Boolean(
        activeEl && (activeEl.isContentEditable || activeEl.getAttribute?.('contenteditable') === 'true')
      );
      const cacheValid =
        !refreshMetrics &&
        cachedEditors.length > 0 &&
        now - lastEditorScanAt < 4000 &&
        cachedEditors.every((e) => e && e.isConnected !== false) &&
        (!activeIsEditable || cachedEditors.includes(activeEl));
      if (cacheValid) return cachedEditors;
      cachedEditors = Array.from(document.querySelectorAll('[data-testid="agent-input-box"] [contenteditable="true"]'));
      lastEditorScanAt = now;
      return cachedEditors;
    }

    function measureSnapshot(refreshMetrics = false, checkScroll = true) {
      if (isDestroyed() || !isEnabled() || typeof document === 'undefined') return null;
      const _t0 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      try {
      const activeEl = document.activeElement;
      const editors = resolveComposerEditors(activeEl, refreshMetrics);
      if (editors.length === 0) return null;
      const sel = typeof document.getSelection === 'function' ? document.getSelection() : null;
      const list = [];
      for (const ed of editors) {
        ensureEditorObserver(ed);
        const host = ed.parentElement;
        if (!host) continue;
        const isFocused = activeEl === ed || Boolean(activeEl && ed.contains && ed.contains(activeEl));
        if (!isFocused) {
          selectionSigCache.delete(ed);
          const cachedCaret = caretNodeCache.get(host);
          const caretVis = cachedCaret && cachedCaret.isConnected !== false
            ? cachedCaret.getAttribute?.('data-ag-cs-caret-visible') === '1'
            : Boolean(host.querySelector?.('.ag-cs-smooth-caret[data-ag-cs-caret-visible="1"]'));
          if (!host.hasAttribute?.('data-ag-cs-caret-host') || ed.hasAttribute?.('data-ag-cs-smooth-caret') || caretVis) {
            list.push({ ed, host, isFocused: false, measured: null, hostRect: null, clientLeft: 0, clientTop: 0, scrollLeft: 0, scrollTop: 0, isNowEmpty: true });
          }
          continue;
        }
        let scrolledOnly = false;
        const rc = sel ? sel.rangeCount || 0 : 0;
        const r0 = rc > 0 && typeof sel.getRangeAt === 'function' ? sel.getRangeAt(0) : null;
        const isCol = r0 && typeof r0.collapsed === 'boolean' ? r0.collapsed : rc > 0 ? Boolean(sel.isCollapsed) : true;
        const fNode = r0 && r0.endContainer !== undefined ? r0.endContainer : rc > 0 ? sel.focusNode : null;
        const fOff = r0 && typeof r0.endOffset === 'number' ? r0.endOffset : rc > 0 ? sel.focusOffset : -1;
        const childCnt = ed.childNodes ? ed.childNodes.length : 0;
        const fChildCnt = fNode
          ? (fNode.nodeType === 3 ? (fNode.parentNode?.childNodes?.length || 0) : (fNode.childNodes?.length || 0))
          : 0;
        let textSig = 0;
        if (fNode && typeof fNode.nodeValue === 'string') {
          textSig = fNode.nodeValue.length;
        } else if (ed.firstChild) {
          const fc = ed.firstChild;
          if (typeof fc.nodeValue === 'string') {
            textSig = fc.nodeValue.length;
          } else if (fc.firstChild && typeof fc.firstChild.nodeValue === 'string') {
            textSig = fc.firstChild.nodeValue.length;
          } else {
            textSig = fc.childNodes ? fc.childNodes.length : 0;
          }
        }
        const prevSig = selectionSigCache.get(ed);
        const alreadySynced = Boolean(prevSig) && (ed.hasAttribute?.('data-ag-cs-smooth-caret') || prevSig.hidden);
        let sameSelection = false;
        if (!refreshMetrics && alreadySynced) {
          sameSelection =
            prevSig.epoch === editorMetricsEpoch &&
            prevSig.rc === rc &&
            prevSig.isCollapsed === isCol &&
            prevSig.focusNode === fNode &&
            prevSig.focusOffset === fOff &&
            prevSig.childCnt === childCnt &&
            prevSig.fChildCnt === fChildCnt &&
            prevSig.textSig === textSig;
          // Zero forced-reflow fast path: skip scrollLeft/scrollTop DOM layout reads unless scroll was flagged or selection actually changed!
          if (sameSelection && !checkScroll) continue;
        }
        const cachedHostPre = hostRectCache.get(host);
        const nowMs = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
        const hostCacheTtl = observedHosts.has(host) && observedHosts.has(ed) ? 10000 : 2500;
        const hostCacheFresh = Boolean(
          !refreshMetrics &&
          !checkScroll &&
          cachedHostPre &&
          cachedHostPre.epoch === editorMetricsEpoch &&
          nowMs - cachedHostPre.at < hostCacheTtl &&
          cachedHostPre.childCnt === childCnt
        );
        const skipScrollReads =
          !checkScroll &&
          !refreshMetrics &&
          !sameSelection &&
          Boolean(prevSig) &&
          prevSig.edScrollLeft === 0 &&
          prevSig.edScrollTop === 0 &&
          prevSig.hostScrollLeft === 0 &&
          prevSig.hostScrollTop === 0 &&
          ((hostCacheFresh && !cachedHostPre.scrollable) || (childCnt <= 1 && textSig <= 80));
        const edScrollLeft = skipScrollReads ? 0 : (ed.scrollLeft || 0);
        const edScrollTop = skipScrollReads ? 0 : (ed.scrollTop || 0);
        const hostScrollLeft = skipScrollReads ? 0 : (host.scrollLeft || 0);
        const hostScrollTop = skipScrollReads ? 0 : (host.scrollTop || 0);
        if (!refreshMetrics && alreadySynced && sameSelection) {
          const sameScroll =
            prevSig.edScrollLeft === edScrollLeft &&
            prevSig.edScrollTop === edScrollTop &&
            prevSig.hostScrollLeft === hostScrollLeft &&
            prevSig.hostScrollTop === hostScrollTop;
          if (sameScroll) continue;
          scrolledOnly = true;
        }
        const knownNonScrollable = Boolean(hostCacheFresh && !cachedHostPre.scrollable && edScrollTop === 0 && hostScrollTop === 0);
        const measured = measureEditorCaretBox(ed, refreshMetrics, checkScroll || edScrollTop > 0 || hostScrollTop > 0, childCnt, textSig, sel, r0, knownNonScrollable);
        let hostRect = null;
        let clientLeft = 0;
        let clientTop = 0;
        if (measured && measured.collapsed) {
          ensureHostResizeObserver(host, ed);
          const cachedHost = hostRectCache.get(host);
          const canReuseHost =
            !refreshMetrics &&
            !checkScroll &&
            cachedHost &&
            cachedHost.epoch === editorMetricsEpoch &&
            nowMs - cachedHost.at < hostCacheTtl &&
            cachedHost.childCnt === childCnt &&
            Math.abs(measured.top - cachedHost.lastMeasuredTop) <= 2;
          if (canReuseHost) {
            hostRect = cachedHost.rect;
            clientLeft = cachedHost.clientLeft;
            clientTop = cachedHost.clientTop;
            cachedHost.lastMeasuredLeft = measured.left;
            cachedHost.lastMeasuredTop = measured.top;
          } else {
            const rawHostRect = host.getBoundingClientRect();
            clientLeft = host.clientLeft || 0;
            clientTop = host.clientTop || 0;
            const scrollable = (ed.scrollHeight || 0) > (ed.clientHeight || 0) + 2;
            hostRect = rawHostRect;
            if (rawHostRect) {
              hostRectCache.set(host, {
                rect: { left: rawHostRect.left, top: rawHostRect.top },
                clientLeft,
                clientTop,
                scrollable,
                epoch: editorMetricsEpoch,
                at: nowMs,
                childCnt,
                lastMeasuredLeft: measured.left,
                lastMeasuredTop: measured.top,
              });
            }
          }
        }
        selectionSigCache.set(ed, {
          epoch: editorMetricsEpoch,
          rc,
          isCollapsed: isCol,
          focusNode: fNode,
          focusOffset: fOff,
          childCnt,
          fChildCnt,
          textSig,
          edScrollLeft,
          edScrollTop,
          hostScrollLeft,
          hostScrollTop,
          hidden: !(measured && measured.collapsed && hostRect),
        });
        let isNowEmpty = true;
        if (fNode && fNode.nodeType === 3) {
          const nv = fNode.nodeValue;
          if (nv && (nv.length > 1 || (nv.length === 1 && nv.charCodeAt(0) !== 0x200b))) {
            if (typeof ed.contains !== 'function' || ed.contains(fNode)) isNowEmpty = false;
          }
        }
        if (isNowEmpty && childCnt > 1 && ed.children && ed.children.length > 1) {
          let blockCnt = 0;
          for (let ci = 0; ci < ed.children.length; ci += 1) {
            const tn = ed.children[ci].tagName;
            if (tn === 'P' || tn === 'DIV') {
              blockCnt += 1;
              if (blockCnt > 1) { isNowEmpty = false; break; }
            }
          }
        }
        if (isNowEmpty) {
          const rawText = ed.textContent || '';
          for (let ti = 0; ti < rawText.length; ti += 1) {
            if (rawText.charCodeAt(ti) !== 0x200b) { isNowEmpty = false; break; }
          }
          if (isNowEmpty) {
            isNowEmpty = ed.querySelectorAll('p, div').length <= 1;
          }
        }
        list.push({
          ed,
          host,
          isFocused,
          measured,
          hostRect,
          clientLeft,
          clientTop,
          scrollLeft: hostScrollLeft,
          scrollTop: hostScrollTop,
          isNowEmpty,
          scrolledOnly,
        });
      }
      return list;
      } finally {
        const _now = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
        G.__agPerfProbe?.recordSpan?.('smoothCaret.measure', Math.max(0, _now - _t0));
      }
    }

    function applyMutations(snapshotList, isTypingEvent = false) {
      if (isDestroyed() || !isEnabled()) {
        teardown();
        return;
      }
      if (!snapshotList || snapshotList.length === 0 || typeof document === 'undefined') return;
      const _t0 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      try {
      runGuardedMut(() => {
        for (const item of snapshotList) {
          const { ed, host, isFocused, measured, hostRect, clientLeft, clientTop, scrollLeft, scrollTop, isNowEmpty, scrolledOnly } = item;
          setAttrIfChanged(host, 'data-ag-cs-caret-host', '1');
          let caret = caretNodeCache.get(host);
          if (!caret || caret.parentElement !== host) caret = host.querySelector('.ag-cs-smooth-caret');
          if (!caret) {
            caret = document.createElement('div');
            caret.className = 'ag-cs-smooth-caret';
            caret.setAttribute('aria-hidden', 'true');
            caret.setAttribute('data-ag-no-i18n', '');
            host.appendChild(caret);
          }
          caretNodeCache.set(host, caret);

          if (!measured || !measured.collapsed || !hostRect) {
            if (caret.hasAttribute('data-ag-cs-caret-visible')) caret.removeAttribute('data-ag-cs-caret-visible');
            if (ed.hasAttribute('data-ag-cs-smooth-caret')) ed.removeAttribute('data-ag-cs-smooth-caret');
            continue;
          }

          const rawDpr = (typeof window !== 'undefined' && Number(window.devicePixelRatio)) || 1;
          const x = snapDevicePx(measured.left - hostRect.left - clientLeft + scrollLeft, rawDpr);
          const y = snapDevicePx(measured.top - hostRect.top - clientTop + scrollTop, rawDpr);
          const h = Math.max(15, snapDevicePx(measured.height || 18, rawDpr));
          const wasVisible = caret.getAttribute('data-ag-cs-caret-visible') === '1';
          const prev = caretPrevState.get(caret);
          const clearedToEmpty = Boolean(prev && prev.empty === false && isNowEmpty);

          if ((isFocused && !wasVisible) || clearedToEmpty || scrolledOnly) {
            caret.style.transition = 'none';
            caret.style.transform = `translate3d(${x}px, ${y}px, 0)`;
            caret.style.height = `${h}px`;
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(() => {
                if (caret.isConnected) caret.style.transition = '';
              });
            } else {
              caret.style.transition = '';
            }
          } else {
            if (!prev || prev.x !== x || prev.y !== y) {
              caret.style.transform = `translate3d(${x}px, ${y}px, 0)`;
            }
            if (!prev || prev.h !== h) {
              caret.style.height = `${h}px`;
            }
          }
          caretPrevState.set(caret, { x, y, h, empty: isNowEmpty });

          if (isFocused) {
            setAttrIfChanged(caret, 'data-ag-cs-caret-visible', '1');
            setAttrIfChanged(ed, 'data-ag-cs-smooth-caret', '1');
            if (isTypingEvent || (prev && (prev.x !== x || prev.y !== y))) {
              setAttrIfChanged(caret, 'data-ag-cs-caret-typing', '1');
              if (caretTypingTimer) clearTimeout(caretTypingTimer);
              caretTypingTimer = setTimeout(() => {
                caretTypingTimer = null;
                if (caret.isConnected) caret.removeAttribute('data-ag-cs-caret-typing');
              }, 420);
            }
          } else {
            if (caret.hasAttribute('data-ag-cs-caret-visible')) caret.removeAttribute('data-ag-cs-caret-visible');
            if (ed.hasAttribute('data-ag-cs-smooth-caret')) ed.removeAttribute('data-ag-cs-smooth-caret');
          }
        }
      });
      } finally {
        const _now = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
        G.__agPerfProbe?.recordSpan?.('smoothCaret.apply', Math.max(0, _now - _t0));
      }
    }

    function sync(isTypingEvent = false, refreshMetrics = false, checkScroll = true) {
      if (isDestroyed() || !isEnabled()) {
        teardown();
        return;
      }
      const _t0 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      try {
        const snap = measureSnapshot(refreshMetrics, checkScroll);
        applyMutations(snap, isTypingEvent);
      } finally {
        const _now = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
        G.__agPerfProbe?.recordSpan?.('smoothCaret.sync', Math.max(0, _now - _t0));
      }
    }

    function queue(isTyping = false, immediate = false, refreshMetrics = false, isScroll = false) {
      if (isDestroyed() || !isEnabled()) return;
      if (isTyping) pendingCaretTyping = true;
      if (refreshMetrics) pendingCaretRefreshMetrics = true;
      if (isScroll) pendingCaretScroll = true;
      if (immediate) {
        if (caretRaf && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(caretRaf);
          caretRaf = 0;
        }
        const typingNow = pendingCaretTyping || isTyping;
        const refreshNow = pendingCaretRefreshMetrics || refreshMetrics;
        const scrollNow = pendingCaretScroll || isScroll;
        pendingCaretTyping = false;
        pendingCaretRefreshMetrics = false;
        pendingCaretScroll = false;
        sync(typingNow, refreshNow, scrollNow);
        return;
      }
      if (caretRaf) return;
      if (typeof requestAnimationFrame === 'function') {
        caretRaf = requestAnimationFrame(() => {
          caretRaf = 0;
          const typingNow = pendingCaretTyping;
          const refreshNow = pendingCaretRefreshMetrics;
          const scrollNow = pendingCaretScroll;
          pendingCaretTyping = false;
          pendingCaretRefreshMetrics = false;
          pendingCaretScroll = false;
          sync(typingNow, refreshNow, scrollNow);
        });
      }
    }

    return {
      teardown,
      bumpMetricsEpoch,
      measureSnapshot,
      applyMutations,
      sync,
      queue,
    };
  }

  const api = { createSmoothCaretController, snapDevicePx };
  if (typeof module === 'object' && module.exports) module.exports = api;
  G.__agPrismSmoothCaret = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
