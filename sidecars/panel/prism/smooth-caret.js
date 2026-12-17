/* Ported from Obsidian Prism (RMvdesi/obsidian-prism), GPL-3.0-only.
 * Modified on 2026-11-26 for antigravity-usage-monitor.
 */
// Obsidian Prism — FastDOM Smooth Typing Caret Engine
// Extracted from ui-runtime.js: separates measure & mutate phases with zero forced layout reflow.

(function (root) {
  'use strict';
  const G = root || (typeof globalThis !== 'undefined' ? globalThis : window);
  if (!G) return;

  const BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'BLOCKQUOTE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL']);
  const BLOCK_DISPLAY_RE = /^(?:block|flex|grid|table|list-item|flow-root)$/;
  const QUOTE_CLASS_RE = /\bquote(?:d|block|card|chip|pill|wrap|box)?\b/i;
  const MARKDOWN_QUOTE_RE = /^\s*>\s*\S/;
  const QUOTE_TRIGGER_WINDOW_MS = 2000;
  const QUOTE_FIX_WINDOW_MS = 450;
  const QUOTE_FIX_MAX_ATTEMPTS = 4;
  const QUOTE_UNDO_SUPPRESS_MS = 350;
  const QUOTE_POINTER_SUPPRESS_MS = 250;
  const QUOTE_NODE_SELECTOR = 'blockquote, [data-lexical-decorator], [contenteditable="false"], [data-testid*="quote" i], [data-quote], [data-lexical-quote]';
  const CONTENT_NODE_SELECTOR = 'blockquote, [data-lexical-decorator], [contenteditable="false"]';

  function snapDevicePx(value, dpr = 1) {
    const v = Number(value) || 0;
    const d = Number.isFinite(Number(dpr)) && Number(dpr) > 0 ? Math.min(4, Number(dpr)) : 1;
    return +(Math.round(v * d) / d).toFixed(3);
  }

  function isPositiveCaretRect(rect) {
    return Boolean(rect && rect.height > 0 && (rect.left > 0 || rect.top > 0 || rect.right > 0));
  }

  function pickValidRect(rects, preferLast) {
    if (!rects || rects.length === 0) return null;
    if (preferLast) {
      for (let i = rects.length - 1; i >= 0; i -= 1) {
        if (isPositiveCaretRect(rects[i])) return rects[i];
      }
      return null;
    }
    for (let i = 0; i < rects.length; i += 1) {
      if (isPositiveCaretRect(rects[i])) return rects[i];
    }
    return null;
  }

  function isRtlElement(el) {
    if (!el || typeof getComputedStyle !== 'function') return false;
    try {
      const target = el.nodeType === 1 ? el : el.parentElement;
      return Boolean(target && getComputedStyle(target).direction === 'rtl');
    } catch {
      return false;
    }
  }

  function hasNonEmptyText(str) {
    if (!str) return false;
    for (let i = 0; i < str.length; i += 1) {
      if (str.charCodeAt(i) !== 0x200b) return true;
    }
    return false;
  }

  function isDecoratorOrNonEditable(node) {
    if (!node || node.nodeType !== 1) return false;
    if (typeof node.hasAttribute === 'function' && node.hasAttribute('data-lexical-decorator')) return true;
    if (typeof node.getAttribute === 'function' && node.getAttribute('contenteditable') === 'false') return true;
    if (node.isContentEditable === false) return true;
    return false;
  }

  function isBlockLikeElement(node, depth = 0) {
    if (!node || node.nodeType !== 1) return false;
    if (BLOCK_TAGS.has(node.nodeName)) return true;
    if (typeof getComputedStyle === 'function') {
      try {
        const disp = getComputedStyle(node)?.display || '';
        if (BLOCK_DISPLAY_RE.test(disp)) return true;
      } catch {}
    }
    if (depth < 2 && isDecoratorOrNonEditable(node) && node.children && node.children.length > 0) {
      for (let i = 0; i < node.children.length; i += 1) {
        if (isBlockLikeElement(node.children[i], depth + 1)) return true;
      }
    }
    return false;
  }

  function hasEditorContent(ed) {
    if (!ed) return false;
    if (hasNonEmptyText(ed.textContent || '')) return true;
    if (typeof ed.querySelector === 'function' && ed.querySelector(CONTENT_NODE_SELECTOR)) return true;
    return false;
  }

  function hasMeaningfulContent(node) {
    if (!node) return false;
    if (node.nodeType === 3) return hasNonEmptyText(node.nodeValue || '');
    if (node.nodeType !== 1) return false;
    if (node.nodeName === 'BR') return false;
    if (isDecoratorOrNonEditable(node)) return true;
    if (hasNonEmptyText(node.textContent || '')) return true;
    if (typeof node.querySelector === 'function' && node.querySelector(CONTENT_NODE_SELECTOR)) return true;
    return false;
  }

  function isQuoteLikeElement(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.classList?.contains?.('ag-cs-smooth-caret')) return false;
    if (node.nodeName === 'BLOCKQUOTE') return true;
    if (isDecoratorOrNonEditable(node)) return true;
    if (typeof node.getAttribute === 'function') {
      const tid = (node.getAttribute('data-testid') || '').toLowerCase();
      if (tid.includes('quote')) return true;
      if (node.hasAttribute('data-quote') || node.hasAttribute('data-lexical-quote')) return true;
    }
    const cls = typeof node.className === 'string' ? node.className : '';
    if (cls && QUOTE_CLASS_RE.test(cls)) return true;
    return false;
  }

  function childIndexOf(parent, child) {
    const list = parent?.childNodes;
    if (!list) return -1;
    for (let i = 0; i < list.length; i += 1) {
      if (list[i] === child) return i;
    }
    return -1;
  }

  function normalizeQuoteRoot(ed, node) {
    let cur = node;
    while (cur && cur.parentNode && cur.parentNode !== ed && isQuoteLikeElement(cur.parentNode)) {
      cur = cur.parentNode;
    }
    return cur;
  }

  function topBlockInEd(ed, node) {
    let cur = node;
    while (cur && cur.parentNode && cur.parentNode !== ed) {
      cur = cur.parentNode;
    }
    return cur && cur.parentNode === ed ? cur : null;
  }

  function findAddedQuoteTarget(ed, records, quoteTriggerActive) {
    if (!ed || !records || records.length === 0) return null;
    for (let r = records.length - 1; r >= 0; r -= 1) {
      const rec = records[r];
      if (!rec) continue;
      if (rec.type === 'childList' && rec.addedNodes && rec.addedNodes.length > 0) {
        for (let i = rec.addedNodes.length - 1; i >= 0; i -= 1) {
          const n = rec.addedNodes[i];
          if (!n || (typeof ed.contains === 'function' && !ed.contains(n))) continue;
          if (n.nodeType === 1) {
            if (n.classList?.contains?.('ag-cs-smooth-caret')) continue;
            if (isQuoteLikeElement(n)) {
              return { node: normalizeQuoteRoot(ed, n), isMarkdown: false };
            }
            if (typeof n.querySelectorAll === 'function') {
              const matches = n.querySelectorAll(QUOTE_NODE_SELECTOR);
              if (matches && matches.length > 0) {
                const candidate = matches[matches.length - 1];
                if (candidate && !candidate.classList?.contains?.('ag-cs-smooth-caret')) {
                  return { node: normalizeQuoteRoot(ed, candidate), isMarkdown: false };
                }
              }
            }
            if (quoteTriggerActive && MARKDOWN_QUOTE_RE.test(n.textContent || '')) {
              const blk = topBlockInEd(ed, n) || n;
              return { node: blk, isMarkdown: true };
            }
          } else if (n.nodeType === 3 && quoteTriggerActive && MARKDOWN_QUOTE_RE.test(n.nodeValue || '')) {
            const blk = topBlockInEd(ed, n) || n;
            return { node: blk, isMarkdown: true };
          }
        }
      } else if (rec.type === 'characterData' && quoteTriggerActive && rec.target) {
        if ((typeof ed.contains !== 'function' || ed.contains(rec.target)) && MARKDOWN_QUOTE_RE.test(rec.target.nodeValue || '')) {
          const blk = topBlockInEd(ed, rec.target) || rec.target;
          return { node: blk, isMarkdown: true };
        }
      }
    }
    return null;
  }

  function hasMeaningfulContentBeforeInScope(scope, sc, so) {
    if (sc.nodeType === 3) {
      if (hasNonEmptyText((sc.nodeValue || '').slice(0, so))) return true;
    } else if (sc.nodeType === 1 && sc.childNodes) {
      for (let i = 0; i < Math.min(so, sc.childNodes.length); i += 1) {
        if (hasMeaningfulContent(sc.childNodes[i])) return true;
      }
    }
    let cur = sc;
    while (cur && cur !== scope) {
      let prev = cur.previousSibling;
      while (prev) {
        if (hasMeaningfulContent(prev)) return true;
        prev = prev.previousSibling;
      }
      cur = cur.parentNode;
    }
    return false;
  }

  function isCaretImmediatelyBeforeNode(ed, sc, so, targetNode, isMarkdownQuote = false) {
    if (!ed || !sc || !targetNode) return false;
    if (typeof ed.contains === 'function' && (!ed.contains(targetNode) || !ed.contains(sc))) return false;

    if (targetNode === sc || (typeof targetNode.contains === 'function' && targetNode.contains(sc))) {
      if (targetNode.nodeName === 'BLOCKQUOTE' || isMarkdownQuote) {
        return !hasMeaningfulContentBeforeInScope(targetNode, sc, so);
      }
      return false;
    }

    // Collect ancestor chain of targetNode up to ed
    const targetAncestors = [];
    let cur = targetNode;
    while (cur) {
      targetAncestors.push(cur);
      if (cur === ed) break;
      cur = cur.parentNode;
    }

    // Find lowest common ancestor (lca) of sc and targetNode
    let lca = sc;
    let scBranch = null;
    while (lca && !targetAncestors.includes(lca)) {
      scBranch = lca;
      lca = lca.parentNode;
    }
    if (!lca) return false;

    const lcaIdx = targetAncestors.indexOf(lca);
    if (lcaIdx <= 0) return false;
    const targetBranch = targetAncestors[lcaIdx - 1];
    const targetIdx = childIndexOf(lca, targetBranch);
    if (targetIdx < 0) return false;

    // Ensure no meaningful content precedes targetNode inside targetBranch
    let tCur = targetNode;
    while (tCur && tCur !== targetBranch) {
      let prev = tCur.previousSibling;
      while (prev) {
        if (hasMeaningfulContent(prev)) return false;
        prev = prev.previousSibling;
      }
      tCur = tCur.parentNode;
    }

    if (sc === lca) {
      if (so > targetIdx) return false;
      const kids = lca.childNodes || [];
      for (let i = so; i < targetIdx; i += 1) {
        if (hasMeaningfulContent(kids[i])) return false;
      }
      return true;
    }

    const scIdx = childIndexOf(lca, scBranch);
    if (scIdx < 0 || scIdx >= targetIdx) return false;

    // Ensure no meaningful content follows (sc, so) inside scBranch
    if (sc.nodeType === 3) {
      if (hasNonEmptyText((sc.nodeValue || '').slice(so))) return false;
    } else if (sc.nodeType === 1 && sc.childNodes) {
      for (let i = so; i < sc.childNodes.length; i += 1) {
        if (hasMeaningfulContent(sc.childNodes[i])) return false;
      }
    }
    let sCur = sc;
    while (sCur && sCur !== scBranch) {
      let next = sCur.nextSibling;
      while (next) {
        if (hasMeaningfulContent(next)) return false;
        next = next.nextSibling;
      }
      sCur = sCur.parentNode;
    }

    // Ensure no meaningful siblings between scBranch and targetBranch
    const kids = lca.childNodes || [];
    for (let i = scIdx + 1; i < targetIdx; i += 1) {
      if (hasMeaningfulContent(kids[i])) return false;
    }
    return true;
  }

  function hasMeaningfulSiblingAfter(node) {
    let next = node?.nextSibling;
    while (next) {
      if (hasMeaningfulContent(next)) return true;
      next = next.nextSibling;
    }
    return false;
  }

  function findLastTextNode(node) {
    if (!node) return null;
    if (node.nodeType === 3) return node;
    const kids = node.childNodes;
    if (!kids || kids.length === 0) return null;
    for (let i = kids.length - 1; i >= 0; i -= 1) {
      const found = findLastTextNode(kids[i]);
      if (found) return found;
    }
    return null;
  }

  function applyCollapsedSelection(sel, destNode, destOffset) {
    if (!sel || !destNode) return false;
    if (typeof sel.collapse === 'function') {
      try {
        sel.collapse(destNode, destOffset);
        return true;
      } catch {}
    }
    if (typeof document !== 'undefined' && typeof document.createRange === 'function' && typeof sel.removeAllRanges === 'function' && typeof sel.addRange === 'function') {
      try {
        const r = document.createRange();
        r.setStart(destNode, destOffset);
        if (typeof r.collapse === 'function') r.collapse(true);
        else if (typeof r.setEnd === 'function') r.setEnd(destNode, destOffset);
        sel.removeAllRanges();
        sel.addRange(r);
        return true;
      } catch {}
    }
    return false;
  }

  function placeCaretAtStartOfEditableBlock(sel, blk) {
    if (!blk) return false;
    const fc = blk.firstChild;
    if (fc && fc.nodeType === 3) {
      return applyCollapsedSelection(sel, fc, 0);
    }
    if (fc && fc.nodeType === 1 && !isDecoratorOrNonEditable(fc) && fc.nodeName !== 'BR' && !BLOCK_TAGS.has(fc.nodeName)) {
      if (fc.firstChild && fc.firstChild.nodeType === 3) {
        return applyCollapsedSelection(sel, fc.firstChild, 0);
      }
    }
    return applyCollapsedSelection(sel, blk, 0);
  }

  function placeCaretAfterNode(ed, sel, targetNode, isMarkdownQuote = false) {
    if (!ed || !sel || !targetNode) return false;
    if (typeof ed.contains === 'function' && !ed.contains(targetNode)) return false;

    if (isMarkdownQuote) {
      let blk = topBlockInEd(ed, targetNode) || targetNode;
      while (blk.nextSibling && blk.nextSibling.nodeType === 1 && MARKDOWN_QUOTE_RE.test(blk.nextSibling.textContent || '')) {
        blk = blk.nextSibling;
      }
      if (blk.nextSibling && blk.nextSibling.nodeType === 1 && !isDecoratorOrNonEditable(blk.nextSibling)) {
        return placeCaretAtStartOfEditableBlock(sel, blk.nextSibling);
      }
      const lastText = findLastTextNode(blk);
      if (lastText) {
        return applyCollapsedSelection(sel, lastText, (lastText.nodeValue || '').length);
      }
      if (blk.nodeType === 1) {
        return applyCollapsedSelection(sel, blk, blk.childNodes ? blk.childNodes.length : 0);
      }
      return false;
    }

    const parent = targetNode.parentNode;
    if (!parent) return false;
    const isBlockQuote = parent === ed || targetNode.nodeName === 'BLOCKQUOTE' || isBlockLikeElement(targetNode);

    if (isBlockQuote) {
      let anchor = targetNode;
      if (
        parent !== ed &&
        parent.parentNode === ed &&
        BLOCK_TAGS.has(parent.nodeName) &&
        !hasMeaningfulSiblingAfter(targetNode) &&
        parent.nextSibling &&
        (parent.nextSibling.nodeType === 3 || (parent.nextSibling.nodeType === 1 && !isDecoratorOrNonEditable(parent.nextSibling)))
      ) {
        anchor = parent;
      }
      const anchorParent = anchor.parentNode;
      const anchorIdx = childIndexOf(anchorParent, anchor);
      const nextSib = anchor.nextSibling;
      if (nextSib && nextSib.nodeType === 3) {
        const off = hasNonEmptyText(nextSib.nodeValue) ? 0 : (nextSib.nodeValue || '').length;
        return applyCollapsedSelection(sel, nextSib, off);
      }
      if (nextSib && nextSib.nodeType === 1 && nextSib.nodeName === 'BR') {
        return anchorIdx >= 0 ? applyCollapsedSelection(sel, anchorParent, anchorIdx + 1) : false;
      }
      if (nextSib && nextSib.nodeType === 1 && !isDecoratorOrNonEditable(nextSib)) {
        return placeCaretAtStartOfEditableBlock(sel, nextSib);
      }
      return anchorIdx >= 0 ? applyCollapsedSelection(sel, anchorParent, anchorIdx + 1) : false;
    }

    // Inline quote/decorator chip inside a block
    const nextSib = targetNode.nextSibling;
    const idx = childIndexOf(parent, targetNode);
    if (nextSib && nextSib.nodeType === 3) {
      const off = hasNonEmptyText(nextSib.nodeValue) ? 0 : (nextSib.nodeValue || '').length;
      return applyCollapsedSelection(sel, nextSib, off);
    }
    if (nextSib && nextSib.nodeType === 1 && nextSib.nodeName === 'BR') {
      return idx >= 0 ? applyCollapsedSelection(sel, parent, idx + 1) : false;
    }
    if (nextSib && nextSib.nodeType === 1 && !isDecoratorOrNonEditable(nextSib)) {
      if (nextSib.firstChild && nextSib.firstChild.nodeType === 3) {
        const off = hasNonEmptyText(nextSib.firstChild.nodeValue) ? 0 : (nextSib.firstChild.nodeValue || '').length;
        return applyCollapsedSelection(sel, nextSib.firstChild, off);
      }
      return idx >= 0 ? applyCollapsedSelection(sel, parent, idx + 1) : false;
    }
    if (
      !hasMeaningfulSiblingAfter(targetNode) &&
      parent !== ed &&
      parent.parentNode === ed &&
      BLOCK_TAGS.has(parent.nodeName) &&
      parent.nextSibling &&
      parent.nextSibling.nodeType === 1 &&
      !isDecoratorOrNonEditable(parent.nextSibling)
    ) {
      return placeCaretAtStartOfEditableBlock(sel, parent.nextSibling);
    }
    return idx >= 0 ? applyCollapsedSelection(sel, parent, idx + 1) : false;
  }

  function isEditorContentEmpty(ed, fNode, childCnt) {
    if (!ed) return true;
    if (fNode && fNode.nodeType === 3) {
      if (hasNonEmptyText(fNode.nodeValue)) {
        if (typeof ed.contains !== 'function' || ed.contains(fNode)) return false;
      }
    }
    if (childCnt > 1 && ed.children && ed.children.length > 1) {
      let blockCnt = 0;
      for (let ci = 0; ci < ed.children.length; ci += 1) {
        const tn = ed.children[ci].tagName;
        if (tn === 'P' || tn === 'DIV') {
          blockCnt += 1;
          if (blockCnt > 1) return false;
        }
      }
    }
    if (hasEditorContent(ed)) return false;
    if (typeof ed.querySelectorAll === 'function' && ed.querySelectorAll('p, div').length > 1) return false;
    return true;
  }

  function createSmoothCaretController({ isDestroyed, isEnabled, setAttrIfChanged, runGuardedMut }) {
    let caretRaf = 0;
    let pendingCaretTyping = false;
    let pendingCaretRefreshMetrics = false;
    let pendingCaretScroll = false;
    let pendingCaretForceMeasure = false;
    let editorMetricsEpoch = 1;
    let cachedEditors = [];
    let lastEditorScanAt = 0;
    const editorMetricsCache = new WeakMap();
    let emptyCaretProbeCache = new WeakMap();
    const caretPrevState = new WeakMap();
    const caretNodeCache = new WeakMap();
    const selectionSigCache = new WeakMap();
    const dirtyEditors = new WeakSet();
    const caretTypingTimers = new WeakMap();
    const activeTypingTimers = new Set();
    const transitionResetRafs = new WeakMap();
    const activeTransitionRafs = new Set();
    const editorObservers = new Map();
    const observedResizeEls = new Set();
    const resizeTargetToEditor = new WeakMap();
    const pendingQuoteFix = new WeakMap();
    let lastUndoAt = new WeakMap();
    let lastUserPointerAt = new WeakMap();
    let lastQuoteTriggerAt = 0;
    let hostResizeObserver = null;

    function markQuoteTrigger() {
      lastQuoteTriggerAt = Date.now();
      lastUndoAt = new WeakMap();
      lastUserPointerAt = new WeakMap();
    }

    function notifyUserInteraction(ed, kind = 'key') {
      if (!ed) return;
      const now = Date.now();
      pendingQuoteFix.delete(ed);
      if (kind === 'undo') lastUndoAt.set(ed, now);
      else if (kind === 'pointer') lastUserPointerAt.set(ed, now);
    }

    function maybeFixPostQuoteSelection(ed, preSel) {
      if (!ed || isDestroyed() || !isEnabled()) return false;
      const pending = pendingQuoteFix.get(ed);
      if (!pending) return false;
      const now = Date.now();
      const windowMs = pending.fromTrigger ? Math.max(QUOTE_FIX_WINDOW_MS, 800) : QUOTE_FIX_WINDOW_MS;
      if (
        now - pending.at > windowMs ||
        pending.attempts >= QUOTE_FIX_MAX_ATTEMPTS ||
        !pending.node ||
        (typeof ed.contains === 'function' && !ed.contains(pending.node))
      ) {
        pendingQuoteFix.delete(ed);
        return false;
      }
      const undoAt = lastUndoAt.get(ed) || 0;
      const ptrAt = lastUserPointerAt.get(ed) || 0;
      const undoSuppress = undoAt >= lastQuoteTriggerAt && now - undoAt < QUOTE_UNDO_SUPPRESS_MS;
      const ptrSuppress = ptrAt >= lastQuoteTriggerAt && now - ptrAt < QUOTE_POINTER_SUPPRESS_MS;
      if (undoSuppress || ptrSuppress) {
        pendingQuoteFix.delete(ed);
        return false;
      }
      const sel =
        preSel !== undefined
          ? preSel
          : typeof document !== 'undefined' && typeof document.getSelection === 'function'
            ? document.getSelection()
            : null;
      if (!sel) return false;
      const rc = sel.rangeCount || 0;
      let needsFix = false;
      if (rc === 0) {
        needsFix = true;
      } else {
        const range = typeof sel.getRangeAt === 'function' ? sel.getRangeAt(0) : null;
        const isCol = range && typeof range.collapsed === 'boolean' ? range.collapsed : Boolean(sel.isCollapsed);
        if (!isCol) return false;
        const sc = range && range.startContainer !== undefined ? range.startContainer : sel.anchorNode;
        const so = range && typeof range.startOffset === 'number' ? range.startOffset : sel.anchorOffset;
        if (sc && (typeof ed.contains !== 'function' || ed.contains(sc))) {
          needsFix = isCaretImmediatelyBeforeNode(ed, sc, so, pending.node, pending.isMarkdown);
        } else {
          return false;
        }
      }
      if (!needsFix) return false;
      const moved = placeCaretAfterNode(ed, sel, pending.node, pending.isMarkdown);
      if (moved) {
        pending.attempts += 1;
        selectionSigCache.delete(ed);
        dirtyEditors.add(ed);
        if (pending.attempts >= QUOTE_FIX_MAX_ATTEMPTS) pendingQuoteFix.delete(ed);
      }
      return moved;
    }

    function resolveCaretHost(ed) {
      let host = ed?.parentElement || null;
      let steps = 0;
      while (host && steps < 4) {
        if (typeof getComputedStyle === 'function') {
          try {
            if (getComputedStyle(host).display !== 'contents') return host;
          } catch {
            return host;
          }
        } else {
          return host;
        }
        host = host.parentElement;
        steps += 1;
      }
      return ed?.parentElement || null;
    }

    function clearTypingTimer(caret) {
      const tid = caretTypingTimers.get(caret);
      if (tid) {
        clearTimeout(tid);
        caretTypingTimers.delete(caret);
        activeTypingTimers.delete(tid);
      }
    }

    function cancelTransitionResetRaf(caret) {
      const rid = transitionResetRafs.get(caret);
      if (rid) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rid);
        transitionResetRafs.delete(caret);
        activeTransitionRafs.delete(rid);
      }
    }

    function pruneDisconnectedObservers() {
      for (const [ed, mo] of editorObservers.entries()) {
        if (!ed || ed.isConnected === false) {
          try { mo.disconnect(); } catch {}
          editorObservers.delete(ed);
        }
      }
      if (hostResizeObserver && observedResizeEls.size > 0) {
        for (const el of Array.from(observedResizeEls)) {
          if (!el || el.isConnected === false) {
            try { hostResizeObserver.unobserve(el); } catch {}
            observedResizeEls.delete(el);
          }
        }
      }
    }

    function ensureHostResizeObserver(host, ed) {
      if (!host || typeof ResizeObserver !== 'function') return;
      if (!hostResizeObserver) {
        try {
          hostResizeObserver = new ResizeObserver((entries) => {
            if (isDestroyed() || !isEnabled()) return;
            let shouldQueue = false;
            const ae = typeof document !== 'undefined' ? document.activeElement : null;
            for (let i = 0; i < entries.length; i += 1) {
              const t = entries[i]?.target;
              if (!t) continue;
              const linkedEd = resizeTargetToEditor.get(t);
              if (linkedEd) {
                selectionSigCache.delete(linkedEd);
                emptyCaretProbeCache.delete(linkedEd);
                dirtyEditors.add(linkedEd);
                const focused = ae === linkedEd || Boolean(ae && linkedEd.contains && linkedEd.contains(ae));
                if (focused || linkedEd.hasAttribute?.('data-ag-cs-smooth-caret')) shouldQueue = true;
              } else {
                shouldQueue = true;
              }
            }
            if (shouldQueue) {
              queue(false, false, true, false);
            }
          });
        } catch {
          hostResizeObserver = null;
        }
      }
      if (!hostResizeObserver) return;
      const card = typeof host.closest === 'function' ? host.closest('.surface-composer-card, [data-testid="agent-input-box"]') : null;
      const targets = [host, ed, card];
      for (let i = 0; i < targets.length; i += 1) {
        const el = targets[i];
        if (!el) continue;
        if (ed) resizeTargetToEditor.set(el, ed);
        if (!observedResizeEls.has(el)) {
          try {
            hostResizeObserver.observe(el);
            observedResizeEls.add(el);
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
      observedResizeEls.clear();
    }

    function ensureEditorObserver(ed) {
      if (!ed || typeof MutationObserver !== 'function') return;
      if (editorObservers.has(ed)) return;
      try {
        const mo = new MutationObserver((records) => {
          if (isDestroyed() || !isEnabled()) return;
          dirtyEditors.add(ed);
          const now = Date.now();
          const undoAt = lastUndoAt.get(ed) || 0;
          const ptrAt = lastUserPointerAt.get(ed) || 0;
          const quoteTriggerActive = now - lastQuoteTriggerAt < QUOTE_TRIGGER_WINDOW_MS;
          const undoSuppress = undoAt >= lastQuoteTriggerAt && now - undoAt < QUOTE_UNDO_SUPPRESS_MS;
          const ptrSuppress = ptrAt >= lastQuoteTriggerAt && now - ptrAt < QUOTE_POINTER_SUPPRESS_MS;
          if (records && records.length > 0 && !undoSuppress && !ptrSuppress) {
            const addedQuote = findAddedQuoteTarget(ed, records, quoteTriggerActive);
            if (addedQuote && addedQuote.node) {
              pendingQuoteFix.set(ed, {
                node: addedQuote.node,
                isMarkdown: Boolean(addedQuote.isMarkdown),
                fromTrigger: quoteTriggerActive,
                at: now,
                attempts: 0,
              });
            }
          }
          let isFocused = false;
          if (typeof document !== 'undefined') {
            const ae = document.activeElement;
            const docHasFocus = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
            isFocused = Boolean(docHasFocus && (ae === ed || (ae && ed.contains && ed.contains(ae))));
          }
          if (isFocused && pendingQuoteFix.has(ed)) {
            maybeFixPostQuoteSelection(ed);
          }
          if (caretRaf) {
            pendingCaretForceMeasure = true;
            return;
          }
          if (typeof document !== 'undefined') {
            const ae = document.activeElement;
            const focused = ae === ed || Boolean(ae && ed.contains && ed.contains(ae));
            if (!focused && !ed.hasAttribute?.('data-ag-cs-smooth-caret')) return;
          }
          queue(false, false, false, false, true);
        });
        mo.observe(ed, { childList: true, characterData: true, subtree: true });
        editorObservers.set(ed, mo);
      } catch {}
    }

    function teardown() {
      disconnectEditorObservers();
      lastQuoteTriggerAt = 0;
      for (const tid of activeTypingTimers) clearTimeout(tid);
      activeTypingTimers.clear();
      if (typeof cancelAnimationFrame === 'function') {
        for (const rid of activeTransitionRafs) cancelAnimationFrame(rid);
      }
      activeTransitionRafs.clear();
      if (caretRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(caretRaf);
        caretRaf = 0;
      }
      pendingCaretTyping = false;
      pendingCaretRefreshMetrics = false;
      pendingCaretScroll = false;
      pendingCaretForceMeasure = false;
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

    function measureEditorCaretBox(ed, host, hostRect, refreshMetrics = false, preSel = undefined, preRange = undefined) {
      if (!ed) return null;
      let _edRect = null;
      const getEdRect = () => (_edRect || (_edRect = ed.getBoundingClientRect()));
      const { padL, fontSize, lineH, estGlyphH, estEmptyTopOffset } = getCachedEditorMetrics(ed, refreshMetrics);
      const minCaretH = Math.max(15, Math.round(fontSize * 1.1));
      const maxCaretH = Math.max(estGlyphH + 2, Math.min(lineH, Math.round(fontSize * 1.45)));

      const normalizeBox = (box) => {
        if (!box || !box.collapsed) return box;
        let { left, top, height } = box;
        if (!Number.isFinite(height) || height <= 0) height = estGlyphH;
        if (height > maxCaretH) {
          top += (height - estGlyphH) * 0.5;
          height = estGlyphH;
        } else if (height < minCaretH) {
          top -= (minCaretH - height) * 0.5;
          height = minCaretH;
        }
        return { collapsed: true, left, top, height };
      };

      const checkScrollBounds = (rawBox) => {
        const box = normalizeBox(rawBox);
        if (!box || !box.collapsed) return box;
        let top = box.top;
        let bottom = box.top + box.height;
        const clipToRect = (r) => {
          if (!r || r.height <= 0) return true;
          if (bottom <= r.top + 1 || top >= r.bottom - 1) return false;
          if (box.left < r.left - 4 || box.left > r.right + 4) return false;
          if (top < r.top) top = r.top;
          if (bottom > r.bottom) bottom = r.bottom;
          return bottom - top >= 4;
        };
        if ((ed.scrollHeight || 0) > (ed.clientHeight || 0) + 2 || (ed.scrollWidth || 0) > (ed.clientWidth || 0) + 2) {
          if (!clipToRect(getEdRect())) return { collapsed: false };
        }
        if (host && host !== ed && ((host.scrollHeight || 0) > (host.clientHeight || 0) + 2 || (host.scrollWidth || 0) > (host.clientWidth || 0) + 2)) {
          const hr = hostRect || host.getBoundingClientRect();
          if (!clipToRect(hr)) return { collapsed: false };
        }
        return { collapsed: true, left: box.left, top, height: bottom - top };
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

      const getElemEdgeRect = (el, wantEnd) => {
        if (!el || el.nodeType !== 1 || el.nodeName === 'BR') return null;
        if (typeof el.getClientRects === 'function') {
          const cRects = el.getClientRects();
          const picked = pickValidRect(cRects, wantEnd);
          if (picked) return picked;
        }
        if (typeof el.getBoundingClientRect === 'function') {
          const bRect = el.getBoundingClientRect();
          if (isPositiveCaretRect(bRect)) return bRect;
        }
        return null;
      };

      const measureTextCharEdge = (textNode, offset) => {
        if (!textNode || textNode.nodeType !== 3 || typeof document.createRange !== 'function') return null;
        const val = textNode.nodeValue || '';
        const len = val.length;
        if (len === 0) return null;
        const rtl = isRtlElement(textNode);

        // Scan backward from offset - 1 for a non-ZWSP character
        for (let i = Math.min(offset - 1, len - 1); i >= 0; i -= 1) {
          if (val.charCodeAt(i) === 0x200b) continue;
          let start = i;
          const end = i + 1;
          const cc = val.charCodeAt(i);
          if (cc >= 0xdc00 && cc <= 0xdfff && i > 0) {
            const hi = val.charCodeAt(i - 1);
            if (hi >= 0xd800 && hi <= 0xdbff) start = i - 1;
          }
          try {
            const tr = document.createRange();
            tr.setStart(textNode, start);
            tr.setEnd(textNode, end);
            const trRect = pickValidRect(tr.getClientRects?.(), true) || (isPositiveCaretRect(tr.getBoundingClientRect?.()) ? tr.getBoundingClientRect() : null);
            if (trRect) {
              let edgeLeft = rtl ? trRect.left : trRect.right;
              const er = getEdRect();
              if (!rtl && er && er.width > 0 && edgeLeft > er.right - 1) {
                const ws = typeof getComputedStyle === 'function' ? String(getComputedStyle(ed)?.whiteSpace || '') : '';
                if (/pre-wrap|break-spaces/i.test(ws)) {
                  edgeLeft = Math.max(er.left, er.right - 1);
                }
              }
              return { collapsed: true, left: edgeLeft, top: trRect.top, height: trRect.height };
            }
          } catch {}
          break;
        }

        // Scan forward from offset for a non-ZWSP character
        for (let i = Math.max(0, offset); i < len; i += 1) {
          if (val.charCodeAt(i) === 0x200b) continue;
          const start = i;
          let end = i + 1;
          const cc = val.charCodeAt(i);
          if (cc >= 0xd800 && cc <= 0xdbff && i + 1 < len) {
            const lo = val.charCodeAt(i + 1);
            if (lo >= 0xdc00 && lo <= 0xdfff) end = i + 2;
          }
          try {
            const tr = document.createRange();
            tr.setStart(textNode, start);
            tr.setEnd(textNode, end);
            const trRect = pickValidRect(tr.getClientRects?.(), false) || (isPositiveCaretRect(tr.getBoundingClientRect?.()) ? tr.getBoundingClientRect() : null);
            if (trRect) {
              return { collapsed: true, left: rtl ? trRect.right : trRect.left, top: trRect.top, height: trRect.height };
            }
          } catch {}
          break;
        }
        return null;
      };

      const measureNodeEdge = (node, wantEnd, containerBlock) => {
        if (!node) return null;
        if (node.nodeType === 3) {
          const val = node.nodeValue || '';
          if (!hasNonEmptyText(val)) return null;
          return measureTextCharEdge(node, wantEnd ? val.length : 0);
        }
        if (node.nodeType !== 1) return null;
        if (node.nodeName === 'BR') {
          const brRect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
          if (!isPositiveCaretRect(brRect)) return null;
          if (wantEnd) {
            const blk = containerBlock && containerBlock !== ed ? containerBlock : null;
            const blkRect = blk && typeof blk.getBoundingClientRect === 'function' ? blk.getBoundingClientRect() : null;
            const lineLeft = blkRect && blkRect.left > 0 ? blkRect.left : getEdRect().left + padL;
            return { collapsed: true, left: lineLeft, top: brRect.top + lineH, height: brRect.height };
          }
          return { collapsed: true, left: brRect.left, top: brRect.top, height: brRect.height };
        }
        if (isDecoratorOrNonEditable(node)) {
          const isBlock = isBlockLikeElement(node);
          let edgeRect = null;
          if (isBlock) {
            if (typeof node.getBoundingClientRect === 'function') {
              const bRect = node.getBoundingClientRect();
              if (isPositiveCaretRect(bRect)) edgeRect = bRect;
            }
            if (!edgeRect && node.firstElementChild && typeof node.firstElementChild.getBoundingClientRect === 'function') {
              const cRect = node.firstElementChild.getBoundingClientRect();
              if (isPositiveCaretRect(cRect)) edgeRect = cRect;
            }
          }
          if (!edgeRect) edgeRect = getElemEdgeRect(node, wantEnd);
          if (!edgeRect) return null;
          if (isBlock) {
            const blk = containerBlock && containerBlock !== ed ? containerBlock : null;
            const blkRect = blk && typeof blk.getBoundingClientRect === 'function' ? blk.getBoundingClientRect() : null;
            const blockLeft = blkRect && blkRect.left > 0 ? blkRect.left : (edgeRect.left > 0 ? edgeRect.left : getEdRect().left + padL);
            if (wantEnd) {
              return { collapsed: true, left: blockLeft, top: edgeRect.bottom + 2, height: estGlyphH };
            }
            return { collapsed: true, left: edgeRect.left, top: edgeRect.top, height: estGlyphH };
          }
          return { collapsed: true, left: wantEnd ? edgeRect.right : edgeRect.left, top: edgeRect.top, height: edgeRect.height };
        }
        if (BLOCK_TAGS.has(node.nodeName)) {
          // Descend into block instead of taking the full-width right edge of <p>/<div>
          const children = node.childNodes || [];
          if (wantEnd) {
            for (let idx = children.length - 1; idx >= 0; idx -= 1) {
              const found = measureNodeEdge(children[idx], true, node);
              if (found) return found;
            }
          } else {
            for (let idx = 0; idx < children.length; idx += 1) {
              const found = measureNodeEdge(children[idx], false, node);
              if (found) return found;
            }
          }
          const bRect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
          if (bRect && (bRect.left > 0 || bRect.top > 0)) {
            return { collapsed: true, left: bRect.left, top: bRect.top, height: Math.min(estGlyphH, bRect.height || estGlyphH) };
          }
          return null;
        }
        const edgeRect = getElemEdgeRect(node, wantEnd);
        if (edgeRect) {
          return { collapsed: true, left: wantEnd ? edgeRect.right : edgeRect.left, top: edgeRect.top, height: edgeRect.height };
        }
        return null;
      };

      const findSiblingCaretBox = (node, wantPrev) => {
        let cur = node;
        let depth = 0;
        while (cur && cur !== ed && depth < 6) {
          let sib = wantPrev ? cur.previousSibling : cur.nextSibling;
          while (sib) {
            if (sib.nodeType === 3 && !hasNonEmptyText(sib.nodeValue)) {
              sib = wantPrev ? sib.previousSibling : sib.nextSibling;
              continue;
            }
            const box = measureNodeEdge(sib, wantPrev, cur.parentNode);
            if (box) return box;
            sib = wantPrev ? sib.previousSibling : sib.nextSibling;
          }
          const parent = cur.parentNode;
          if (!parent || parent === ed || BLOCK_TAGS.has(parent.nodeName)) break;
          cur = parent;
          depth += 1;
        }
        return null;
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
            pickValidRect(rects, true) ||
            (typeof range.getBoundingClientRect === 'function' && isPositiveCaretRect(range.getBoundingClientRect())
              ? range.getBoundingClientRect()
              : null);
          if (r0) {
            return checkScrollBounds({ collapsed: true, left: r0.left, top: r0.top, height: r0.height });
          }

          const sc = range.startContainer;
          const so = range.startOffset;

          if (sc?.nodeName === 'BR' && typeof sc.getBoundingClientRect === 'function') {
            const brRect = sc.getBoundingClientRect();
            if (isPositiveCaretRect(brRect)) {
              if (!hasNonEmptyText(ed.textContent || '')) cacheEmptyProbe(brRect);
              return checkScrollBounds({ collapsed: true, left: brRect.left, top: brRect.top, height: brRect.height });
            }
          }

          if (sc && sc.nodeType === 3) {
            const textBox = measureTextCharEdge(sc, so);
            if (textBox) return checkScrollBounds(textBox);
            const prevSibBox = findSiblingCaretBox(sc, true);
            if (prevSibBox) return checkScrollBounds(prevSibBox);
            const nextSibBox = findSiblingCaretBox(sc, false);
            if (nextSibBox) return checkScrollBounds(nextSibBox);
            let pEl = sc.parentElement;
            let pDepth = 0;
            while (pEl && pEl !== ed && pDepth < 4) {
              if (typeof pEl.getBoundingClientRect === 'function') {
                const pr = pEl.getBoundingClientRect();
                if (isPositiveCaretRect(pr)) {
                  return checkScrollBounds({ collapsed: true, left: pr.left, top: pr.top, height: pr.height });
                }
              }
              pEl = pEl.parentElement;
              pDepth += 1;
            }
          }

          if (sc && sc.nodeType === 1) {
            const childAt = sc.childNodes?.[so];
            if (childAt?.nodeName === 'BR' && typeof childAt.getBoundingClientRect === 'function') {
              const brRect = childAt.getBoundingClientRect();
              if (isPositiveCaretRect(brRect)) {
                if (sc.childNodes.length <= 1 && !hasEditorContent(ed)) cacheEmptyProbe(brRect);
                return checkScrollBounds({ collapsed: true, left: brRect.left, top: brRect.top, height: brRect.height });
              }
            }
            const childPrev = so > 0 ? sc.childNodes?.[so - 1] : null;
            if (childPrev?.nodeName === 'BR' && typeof childPrev.getBoundingClientRect === 'function') {
              const brRect = childPrev.getBoundingClientRect();
              if (isPositiveCaretRect(brRect)) {
                let hasPriorContent = false;
                for (let k = so - 2; k >= 0; k -= 1) {
                  const sib = sc.childNodes[k];
                  if (sib && (sib.nodeType === 1 || hasNonEmptyText(sib.nodeValue))) {
                    hasPriorContent = true;
                    break;
                  }
                }
                const isManagedEmptyLine =
                  !hasPriorContent &&
                  ((typeof childPrev.hasAttribute === 'function' && childPrev.hasAttribute('data-lexical-managed-linebreak')) ||
                    sc.childNodes.length === 1);
                const scRect = sc !== ed && typeof sc.getBoundingClientRect === 'function' ? sc.getBoundingClientRect() : null;
                const lineLeft = scRect && scRect.left > 0 ? scRect.left : getEdRect().left + padL;
                const lineTop = isManagedEmptyLine ? brRect.top : brRect.top + lineH;
                const box = { collapsed: true, left: lineLeft, top: lineTop, height: brRect.height };
                if (isManagedEmptyLine && sc.childNodes.length <= 1 && !hasEditorContent(ed)) cacheEmptyProbe(box);
                return checkScrollBounds(box);
              }
            }
            let prevNode = childPrev || null;
            while (prevNode && prevNode.nodeType === 3 && !hasNonEmptyText(prevNode.nodeValue)) {
              prevNode = prevNode.previousSibling;
            }
            let nextNode = childAt || null;
            while (nextNode && nextNode.nodeType === 3 && !hasNonEmptyText(nextNode.nodeValue)) {
              nextNode = nextNode.nextSibling;
            }
            const preferNext = Boolean(
              nextNode &&
              !isDecoratorOrNonEditable(nextNode) &&
              prevNode &&
              (isDecoratorOrNonEditable(prevNode) || BLOCK_TAGS.has(prevNode.nodeName) || isBlockLikeElement(prevNode))
            );
            if (preferNext) {
              const nextBox = measureNodeEdge(nextNode, false, sc);
              if (nextBox) return checkScrollBounds(nextBox);
            }
            if (prevNode) {
              const prevBox = measureNodeEdge(prevNode, true, sc);
              if (prevBox) return checkScrollBounds(prevBox);
            }
            if (nextNode && !preferNext) {
              const nextBox = measureNodeEdge(nextNode, false, sc);
              if (nextBox) return checkScrollBounds(nextBox);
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

      // If the editor already has content (text or quote/decorator blocks) and range measurement
      // failed or selection has not moved into the editor yet, do not teleport to top-left (0, 0).
      if (hasEditorContent(ed)) {
        return null;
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
      pruneDisconnectedObservers();
      cachedEditors = Array.from(document.querySelectorAll('[data-testid="agent-input-box"] [contenteditable="true"]'));
      lastEditorScanAt = now;
      return cachedEditors;
    }

    function measureSnapshot(refreshMetrics = false, checkScroll = true, forceMeasure = false) {
      if (isDestroyed() || !isEnabled() || typeof document === 'undefined') return null;
      const _t0 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      try {
        const activeEl = document.activeElement;
        const docHasFocus = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
        const editors = resolveComposerEditors(activeEl, refreshMetrics);
        if (editors.length === 0) return null;
        const sel = typeof document.getSelection === 'function' ? document.getSelection() : null;
        const list = [];
        for (const ed of editors) {
          ensureEditorObserver(ed);
          const host = resolveCaretHost(ed);
          if (!host) continue;
          const isFocused = Boolean(docHasFocus && (activeEl === ed || (activeEl && ed.contains && ed.contains(activeEl))));
          if (!isFocused) {
            selectionSigCache.delete(ed);
            dirtyEditors.delete(ed);
            const cachedCaret = caretNodeCache.get(host);
            const caretVis = cachedCaret && cachedCaret.isConnected !== false
              ? cachedCaret.getAttribute?.('data-ag-cs-caret-visible') === '1'
              : Boolean(host.querySelector?.('.ag-cs-smooth-caret[data-ag-cs-caret-visible="1"]'));
            if (!host.hasAttribute?.('data-ag-cs-caret-host') || ed.hasAttribute?.('data-ag-cs-smooth-caret') || caretVis) {
              list.push({
                ed,
                host,
                isFocused: false,
                measured: null,
                hostRect: null,
                clientLeft: 0,
                clientTop: 0,
                scrollLeft: 0,
                scrollTop: 0,
                scaleX: 1,
                scaleY: 1,
                isNowEmpty: true,
                scrolledOnly: false,
              });
            }
            continue;
          }

          if (pendingQuoteFix.has(ed)) {
            maybeFixPostQuoteSelection(ed, sel);
          }

          let scrolledOnly = false;
          const rc = sel ? sel.rangeCount || 0 : 0;
          const r0 = rc > 0 && typeof sel.getRangeAt === 'function' ? sel.getRangeAt(0) : null;
          const isCol = r0 && typeof r0.collapsed === 'boolean' ? r0.collapsed : rc > 0 ? Boolean(sel.isCollapsed) : true;
          const sNode = r0 && r0.startContainer !== undefined ? r0.startContainer : rc > 0 ? sel.anchorNode : null;
          const sOff = r0 && typeof r0.startOffset === 'number' ? r0.startOffset : rc > 0 ? sel.anchorOffset : -1;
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

          const isDirty = dirtyEditors.has(ed);
          const prevSig = selectionSigCache.get(ed);
          const alreadySynced = Boolean(prevSig) && (ed.hasAttribute?.('data-ag-cs-smooth-caret') || prevSig.hidden);
          let sameSelection = false;
          if (!refreshMetrics && !forceMeasure && !isDirty && alreadySynced) {
            sameSelection =
              prevSig.epoch === editorMetricsEpoch &&
              prevSig.rc === rc &&
              prevSig.isCollapsed === isCol &&
              prevSig.startNode === sNode &&
              prevSig.startOffset === sOff &&
              prevSig.focusNode === fNode &&
              prevSig.focusOffset === fOff &&
              prevSig.childCnt === childCnt &&
              prevSig.fChildCnt === fChildCnt &&
              prevSig.textSig === textSig;
            // Zero forced-reflow fast path when nothing in the editor changed and no scroll/layout refresh was requested.
            if (sameSelection && !checkScroll) continue;
          }

          const edScrollLeft = ed.scrollLeft || 0;
          const edScrollTop = ed.scrollTop || 0;
          const hostScrollLeft = host.scrollLeft || 0;
          const hostScrollTop = host.scrollTop || 0;
          if (!refreshMetrics && !forceMeasure && !isDirty && alreadySynced && sameSelection) {
            const sameScroll =
              prevSig.edScrollLeft === edScrollLeft &&
              prevSig.edScrollTop === edScrollTop &&
              prevSig.hostScrollLeft === hostScrollLeft &&
              prevSig.hostScrollTop === hostScrollTop;
            if (sameScroll) continue;
            scrolledOnly = true;
          }

          dirtyEditors.delete(ed);
          ensureHostResizeObserver(host, ed);

          // Always read fresh hostRect in the same layout frame as range measurement (zero extra reflow!).
          const hostRect = host.getBoundingClientRect();
          const measured = measureEditorCaretBox(ed, host, hostRect, refreshMetrics, sel, r0);
          if (measured === null) {
            // Transient measurement failure on non-empty editor: keep previous visual state instead of jumping.
            continue;
          }

          const clientLeft = host.clientLeft || 0;
          const clientTop = host.clientTop || 0;
          let scaleX = 1;
          let scaleY = 1;
          if (hostRect && host.offsetWidth > 0 && host.offsetHeight > 0) {
            const sx = hostRect.width / host.offsetWidth;
            const sy = hostRect.height / host.offsetHeight;
            if (Number.isFinite(sx) && sx > 0.1 && Math.abs(sx - 1) > 0.02) scaleX = sx;
            if (Number.isFinite(sy) && sy > 0.1 && Math.abs(sy - 1) > 0.02) scaleY = sy;
          }

          selectionSigCache.set(ed, {
            epoch: editorMetricsEpoch,
            rc,
            isCollapsed: isCol,
            startNode: sNode,
            startOffset: sOff,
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

          const isNowEmpty = isEditorContentEmpty(ed, fNode, childCnt);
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
            scaleX,
            scaleY,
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
            const {
              ed,
              host,
              isFocused,
              measured,
              hostRect,
              clientLeft,
              clientTop,
              scrollLeft,
              scrollTop,
              scaleX = 1,
              scaleY = 1,
              isNowEmpty,
              scrolledOnly,
            } = item;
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

            if (!isFocused || !measured || !measured.collapsed || !hostRect) {
              clearTypingTimer(caret);
              cancelTransitionResetRaf(caret);
              if (caret.hasAttribute('data-ag-cs-caret-typing')) caret.removeAttribute('data-ag-cs-caret-typing');
              if (caret.hasAttribute('data-ag-cs-caret-visible')) caret.removeAttribute('data-ag-cs-caret-visible');
              if (ed.hasAttribute('data-ag-cs-smooth-caret')) ed.removeAttribute('data-ag-cs-smooth-caret');
              continue;
            }

            const rawDpr = (typeof window !== 'undefined' && Number(window.devicePixelRatio)) || 1;
            const rawX = (measured.left - hostRect.left) / scaleX - clientLeft + scrollLeft;
            const rawY = (measured.top - hostRect.top) / scaleY - clientTop + scrollTop;
            const x = snapDevicePx(rawX, rawDpr);
            const y = snapDevicePx(rawY, rawDpr);
            const h = Math.max(4, snapDevicePx((measured.height || 18) / scaleY, rawDpr));
            const wasVisible = caret.getAttribute('data-ag-cs-caret-visible') === '1';
            const prev = caretPrevState.get(caret);
            const clearedToEmpty = Boolean(prev && prev.empty === false && isNowEmpty);
            const hostMoved = Boolean(
              prev &&
              (Math.abs(hostRect.left - prev.hostLeft) > 0.5 || Math.abs(hostRect.top - prev.hostTop) > 0.5)
            );
            const wrappedLineJump = Boolean(
              prev && Math.abs(y - prev.y) > 4 && Math.abs(x - prev.x) > 96
            );
            const shouldSnap = !wasVisible || clearedToEmpty || scrolledOnly || hostMoved || wrappedLineJump;

            if (shouldSnap) {
              cancelTransitionResetRaf(caret);
              caret.style.transition = 'none';
              caret.style.transform = `translate3d(${x}px, ${y}px, 0)`;
              caret.style.height = `${h}px`;
              if (typeof requestAnimationFrame === 'function') {
                const rid = requestAnimationFrame(() => {
                  transitionResetRafs.delete(caret);
                  activeTransitionRafs.delete(rid);
                  if (caret.isConnected) caret.style.transition = '';
                });
                transitionResetRafs.set(caret, rid);
                activeTransitionRafs.add(rid);
              } else {
                caret.style.transition = '';
              }
            } else {
              if (caret.style.transition === 'none' && !transitionResetRafs.has(caret)) {
                caret.style.transition = '';
              }
              if (!prev || prev.x !== x || prev.y !== y) {
                caret.style.transform = `translate3d(${x}px, ${y}px, 0)`;
              }
              if (!prev || prev.h !== h) {
                caret.style.height = `${h}px`;
              }
            }

            const posChanged = !prev || prev.x !== x || prev.y !== y;
            caretPrevState.set(caret, {
              x,
              y,
              h,
              empty: isNowEmpty,
              hostLeft: hostRect.left,
              hostTop: hostRect.top,
            });

            setAttrIfChanged(caret, 'data-ag-cs-caret-visible', '1');
            setAttrIfChanged(ed, 'data-ag-cs-smooth-caret', '1');
            if (isTypingEvent || (wasVisible && posChanged && !hostMoved && !scrolledOnly)) {
              setAttrIfChanged(caret, 'data-ag-cs-caret-typing', '1');
              clearTypingTimer(caret);
              const tid = setTimeout(() => {
                caretTypingTimers.delete(caret);
                activeTypingTimers.delete(tid);
                if (caret.isConnected) caret.removeAttribute('data-ag-cs-caret-typing');
              }, 420);
              caretTypingTimers.set(caret, tid);
              activeTypingTimers.add(tid);
            }
          }
        });
      } finally {
        const _now = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
        G.__agPerfProbe?.recordSpan?.('smoothCaret.apply', Math.max(0, _now - _t0));
      }
    }

    function sync(isTypingEvent = false, refreshMetrics = false, checkScroll = true, forceMeasure = false) {
      if (isDestroyed() || !isEnabled()) {
        teardown();
        return;
      }
      const _t0 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      try {
        const snap = measureSnapshot(refreshMetrics, checkScroll, forceMeasure || isTypingEvent);
        applyMutations(snap, isTypingEvent);
      } finally {
        const _now = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
        G.__agPerfProbe?.recordSpan?.('smoothCaret.sync', Math.max(0, _now - _t0));
      }
    }

    function queue(isTyping = false, immediate = false, refreshMetrics = false, isScroll = false, forceMeasure = false) {
      if (isDestroyed() || !isEnabled()) return;
      if (isTyping) pendingCaretTyping = true;
      if (refreshMetrics) pendingCaretRefreshMetrics = true;
      if (isScroll) pendingCaretScroll = true;
      if (forceMeasure || isTyping || refreshMetrics) pendingCaretForceMeasure = true;
      if (immediate) {
        if (caretRaf && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(caretRaf);
          caretRaf = 0;
        }
        const typingNow = pendingCaretTyping || isTyping;
        const refreshNow = pendingCaretRefreshMetrics || refreshMetrics;
        const scrollNow = pendingCaretScroll || isScroll;
        const forceNow = pendingCaretForceMeasure || forceMeasure || typingNow || refreshNow;
        pendingCaretTyping = false;
        pendingCaretRefreshMetrics = false;
        pendingCaretScroll = false;
        pendingCaretForceMeasure = false;
        sync(typingNow, refreshNow, scrollNow, forceNow);
        return;
      }
      if (caretRaf) return;
      if (typeof requestAnimationFrame === 'function') {
        caretRaf = requestAnimationFrame(() => {
          caretRaf = 0;
          const typingNow = pendingCaretTyping;
          const refreshNow = pendingCaretRefreshMetrics;
          const scrollNow = pendingCaretScroll;
          const forceNow = pendingCaretForceMeasure;
          pendingCaretTyping = false;
          pendingCaretRefreshMetrics = false;
          pendingCaretScroll = false;
          pendingCaretForceMeasure = false;
          sync(typingNow, refreshNow, scrollNow, forceNow);
        });
      }
    }

    return {
      teardown,
      bumpMetricsEpoch,
      markQuoteTrigger,
      notifyUserInteraction,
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
