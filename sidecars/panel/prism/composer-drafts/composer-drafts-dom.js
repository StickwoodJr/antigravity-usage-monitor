/**
 * Ported & adapted from Obsidian Prism (`vendor/composer-drafts/composer-drafts-dom.js`) by @RMvdesi (GPL-3.0-only).
 * Modified on 2026-12-09 for antigravity-usage-monitor.
 */
// Obsidian Prism -- Ch25 Composer Drafts Stateless DOM & Text Helpers
// 无状态编辑器读写、纯文本规范化、作用域推导与多分屏识别（供 composer-drafts-client.js 消费）
(function (root) {
  'use strict';
  var G = root || (typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : null);
  if (!G) return;

  var MAX_CLIENT_TEXT = 32768;
  var SCOPE_RE = /^[A-Za-z0-9._:@+%\/-]{1,256}$/;

  // @host-compat composerEditor
  var ROOT_SEL = '[id="antigravity.agentSidePanelInputBox"],[data-testid="agent-input-box"]';
  var ED_SEL = '[data-lexical-editor="true"],[contenteditable="true"],textarea';
  var PANE_SEL = '[data-testid="conversation-view"],.conversation-view,.agy-conversation,[data-testid="chat-panel"],[data-tiling-pane]';
  var EXCL_SEL = '[data-side-panel-focus-scope="true"],[data-testid="side-question-panel"],[data-testid="subagent-tab-conversation"],[role="dialog"],[aria-modal="true"],[data-testid="ag-prism-dock-host"],[data-ag-owned="1"]';
  var CASCADE_SEL = '[data-cascade-id]';
  var PROJECT_ATTRS = ['data-project-id', 'data-workspace-id'];
  var BLOCK_TAGS = { P: 1, DIV: 1, LI: 1, BLOCKQUOTE: 1, PRE: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1 };

  var isFn = (val) => typeof val === 'function';
  var isStr = (val) => typeof val === 'string';
  var closestSafe = (el, sel) => (el && el.closest ? el.closest(sel) : null);
  var isExcluded = (el) => Boolean(closestSafe(el, EXCL_SEL));
  var getAttr = (el, key) => String((el && el.getAttribute && el.getAttribute(key)) || '').trim();
  var normNewlines = (text) => String(text).replace(/\r\n?/g, '\n');
  var pickCtor = (win, name) => (win && win[name]) || G[name] || null;
  function focusSafe(el) {
    try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch {} }
  }

  function isVisible(el) {
    if (!el || el.hidden === true || el.isConnected === false) return false;
    var st = el.style;
    if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return false;
    if (closestSafe(el, '[hidden],.hidden')) return false;
    if (isFn(el.getBoundingClientRect)) {
      var rect = el.getBoundingClientRect();
      if (rect && (rect.width <= 0 || rect.height <= 0)) return false;
    }
    return true;
  }

  function extractBlockPlainText(rootNode) {
    var out = '';
    var walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) { out += String(node.textContent || node.nodeValue || ''); return; }
      var tag = String(node.tagName || '').toUpperCase();
      if (tag === 'BR') { out += '\n'; return; }
      var kids = node.childNodes;
      if (!kids || !kids.length) return;
      for (var idx = 0; idx < kids.length; idx++) {
        var child = kids[idx], childTag = String((child && child.tagName) || '').toUpperCase();
        var isBlk = Boolean(child && child.nodeType !== 3 && BLOCK_TAGS[childTag]);
        if (isBlk && out.length > 0 && out.charAt(out.length - 1) !== '\n') out += '\n';
        walk(child);
        if (isBlk && idx + 1 < kids.length && out.charAt(out.length - 1) !== '\n') out += '\n';
      }
    };
    walk(rootNode);
    return out;
  }

  function readEditorPlainText(ed) {
    if (!ed) return '';
    if (isStr(ed.value)) return normNewlines(ed.value);
    if (isStr(ed.__lexicalTextContent)) return normNewlines(ed.__lexicalTextContent);
    if (ed.childNodes && ed.childNodes.length) {
      return normNewlines(extractBlockPlainText(ed));
    }
    return normNewlines(ed.textContent || '');
  }

  function stripForSave(text) {
    var norm = normNewlines(text == null ? '' : text).replace(/\u0000/g, '');
    return norm.length > MAX_CLIENT_TEXT ? norm.slice(0, MAX_CLIENT_TEXT) : norm;
  }

  function isEmptyText(text) {
    return String(text || '').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim() === '';
  }

  function sanitizeScopeId(raw) {
    var trimmed = String(raw == null ? '' : raw).trim();
    return (!trimmed || trimmed.length > 256 || /[\u0000\r\n]/.test(trimmed) || !SCOPE_RE.test(trimmed)) ? '' : trimmed;
  }

  function safeLocation(win, doc) {
    var loc = (win && win.location) || (doc && doc.location) || null;
    return loc ? { pathname: String(loc.pathname || ''), hash: String(loc.hash || ''), search: String(loc.search || '') } : null;
  }

  function parseQuery(raw) {
    try {
      var queryText = String(raw || '');
      if (!queryText) return null;
      if (queryText.charAt(0) === '#') queryText = queryText.slice(1);
      var qIdx = queryText.indexOf('?');
      if (qIdx >= 0) queryText = queryText.slice(qIdx + 1);
      return (!queryText || typeof URLSearchParams !== 'function') ? null : new URLSearchParams(queryText);
    } catch { return null; }
  }

  function findUniqueAttr(list, attr) {
    var unique = '', node = null, dup = false;
    for (var idx = 0; idx < list.length; idx++) {
      if (isExcluded(list[idx])) continue;
      var val = getAttr(list[idx], attr);
      if (!val) continue;
      if (!unique) { unique = val; node = list[idx]; }
      else if (unique === val) dup = true;
      else return { val: '', node: null };
    }
    return { val: unique, node: dup ? null : node };
  }

  function pickLocalAttr(el, rootEl, attr) {
    var sel = '[' + attr + ']';
    var direct = getAttr(el, attr) || getAttr(closestSafe(el, sel), attr) ||
      getAttr(rootEl, attr) || getAttr(closestSafe(rootEl, sel), attr);
    if (direct) return direct;
    var pane = closestSafe(el, PANE_SEL) || closestSafe(rootEl, PANE_SEL) || null;
    if (!pane || isExcluded(pane)) return '';
    return getAttr(pane, attr) || (isFn(pane.querySelectorAll) ? findUniqueAttr(pane.querySelectorAll(sel), attr).val : '');
  }

  function resolveDraftScopeKey(doc, win, rootEl, edEl, totalCount, cachedDocCid, docOut) {
    var count = typeof totalCount === 'number' ? totalCount : 1;
    var localCid = sanitizeScopeId(pickLocalAttr(edEl, rootEl, 'data-cascade-id'));
    if (localCid) return 'c:' + localCid;
    for (var pIdx = 0; pIdx < PROJECT_ATTRS.length; pIdx++) {
      var localPid = sanitizeScopeId(pickLocalAttr(edEl, rootEl, PROJECT_ATTRS[pIdx]));
      if (localPid) return 'home:' + localPid;
    }
    if (count !== 1) return '';

    var loc = safeLocation(win, doc);
    if (loc) {
      var match = /\/c\/([a-zA-Z0-9_-]+)/.exec(loc.pathname + loc.hash);
      var urlCid = match ? sanitizeScopeId(match[1]) : '';
      if (urlCid) return 'c:' + urlCid;
    }
    var cleanDocCid = '';
    if (cachedDocCid) {
      cleanDocCid = sanitizeScopeId(cachedDocCid);
    } else if (cachedDocCid !== false && doc && isFn(doc.querySelectorAll)) {
      var hit = findUniqueAttr(doc.querySelectorAll(CASCADE_SEL), 'data-cascade-id');
      cleanDocCid = sanitizeScopeId(hit.val);
      if (cleanDocCid && docOut) { docOut.cid = cleanDocCid; docOut.node = hit.node; }
    }
    if (cleanDocCid) return 'c:' + cleanDocCid;
    var project = '';
    if (loc) {
      for (var qi = 0; qi < 2; qi++) {
        var params = parseQuery(qi === 0 ? loc.search : loc.hash);
        if (params) {
          project = params.get('project') || params.get('workspace') || params.get('folder') || '';
          if (project) break;
        }
      }
    }
    if (!project && doc && isFn(doc.querySelector)) {
      for (var attrIdx = 0; attrIdx < PROJECT_ATTRS.length; attrIdx++) {
        var host = doc.querySelector('[' + PROJECT_ATTRS[attrIdx] + ']');
        if (host && !isExcluded(host)) {
          project = getAttr(host, PROJECT_ATTRS[attrIdx]);
          if (project) break;
        }
      }
    }
    var pid = sanitizeScopeId(project);
    return pid ? 'home:' + pid : '';
  }

  function findComposers(doc) {
    var out = [], seen = new Set();
    if (!doc || !isFn(doc.querySelectorAll)) return out;
    var roots = doc.querySelectorAll(ROOT_SEL);
    for (var idx = 0; idx < roots.length; idx++) {
      var rootEl = roots[idx];
      if (!rootEl || isExcluded(rootEl)) continue;
      var editors = rootEl.querySelectorAll(ED_SEL);
      for (var edIdx = 0; edIdx < editors.length; edIdx++) {
        var ed = editors[edIdx];
        if (ed && !seen.has(ed) && !isExcluded(ed) && (isVisible(ed) || ed === doc.activeElement)) {
          seen.add(ed);
          out.push({ rootEl: rootEl, editor: ed });
        }
      }
    }
    return out;
  }

  function findComposer(doc) { return findComposers(doc)[0] || null; }

  function writeMultilineDom(doc, ed, text) {
    while (ed.firstChild) ed.removeChild(ed.firstChild);
    var lines = text.split('\n');
    for (var idx = 0; idx < lines.length; idx++) {
      var para = doc.createElement('p');
      para.appendChild(lines[idx] === '' ? doc.createElement('br') : doc.createTextNode(lines[idx]));
      ed.appendChild(para);
    }
  }

  function writeEditorPlainText(win, doc, ed, text) {
    if (!ed || !isStr(text)) return false;
    try {
      if (isStr(ed.value)) {
        ed.value = text;
        try { ed.selectionStart = ed.selectionEnd = text.length; } catch {}
        var EvCtor = pickCtor(win, 'Event');
        if (isFn(EvCtor) && isFn(ed.dispatchEvent)) ed.dispatchEvent(new EvCtor('input', { bubbles: true }));
        return true;
      }
      var prevActive = doc.activeElement || null;
      var isOtherEl = (el) => Boolean(el && el !== ed && el !== doc.body && el !== doc.documentElement);
      var otherFocused = isOtherEl(prevActive);
      var isLexical = Boolean((ed.getAttribute && ed.getAttribute('data-lexical-editor') === 'true') || (ed.dataset && ed.dataset.lexicalEditor === 'true') || ('__lexicalTextContent' in ed));
      var ok = false;
      if (!otherFocused) {
        var didFocusEd = false;
        var setFocusSel = () => {
          if (prevActive !== ed && isFn(ed.focus)) { didFocusEd = true; focusSafe(ed); }
          if (isFn(doc.createRange) && isFn(doc.getSelection)) {
            var sel = doc.getSelection(), range = sel && isFn(sel.removeAllRanges) && isFn(sel.addRange) ? doc.createRange() : null;
            if (range) { range.selectNodeContents(ed); sel.removeAllRanges(); sel.addRange(range); }
          }
        };
        var restoreFocus = () => {
          if (isOtherEl(prevActive) && isFn(prevActive.focus)) {
            if (doc.activeElement === ed) focusSafe(prevActive);
          } else if ((didFocusEd || (prevActive !== ed && doc.activeElement === ed)) && isFn(ed.blur)) {
            try { ed.blur(); } catch {}
          }
        };
        if (isLexical) {
          var norm = normNewlines(text);
          var runLexicalExec = () => {
            if (!isFn(doc.execCommand)) return false;
            try {
              setFocusSel();
              var lines = norm.split('\n'), stepOk = true;
              for (var lineIdx = 0; lineIdx < lines.length; lineIdx++) {
                if (lineIdx > 0 && !doc.execCommand('insertLineBreak', false, '')) { stepOk = false; break; }
                if (lines[lineIdx] !== '' && !doc.execCommand('insertText', false, lines[lineIdx])) { stepOk = false; break; }
              }
              return stepOk;
            } catch { return false; }
          };
          var pasteAccepted = false;
          try {
            var DT = pickCtor(win, 'DataTransfer'), CEv = pickCtor(win, 'ClipboardEvent');
            if (DT && CEv && isFn(ed.dispatchEvent)) {
              var dt = new DT();
              if (isFn(dt.setData)) dt.setData('text/plain', text);
              var pasteEv = new CEv('paste', { bubbles: true, cancelable: true, clipboardData: dt });
              if (pasteEv.clipboardData !== dt) { try { Object.defineProperty(pasteEv, 'clipboardData', { value: dt, configurable: true }); } catch {} }
              setFocusSel();
              ed.dispatchEvent(pasteEv);
              var afterPaste = readEditorPlainText(ed);
              if (isEmptyText(norm) ? isEmptyText(afterPaste) : (afterPaste === norm || afterPaste.indexOf(norm) >= 0)) {
                ok = true;
              } else if (pasteEv.defaultPrevented === true) {
                ok = true;
                pasteAccepted = true;
              }
            }
          } catch {}
          if (!ok && runLexicalExec()) ok = true;
          restoreFocus();
          if (pasteAccepted && !isEmptyText(norm) && isFn(doc.execCommand)) {
            Promise.resolve().then(() => {
              if (ed.isConnected === false) return;
              var curText = readEditorPlainText(ed);
              if (!isEmptyText(curText) && (curText === norm || curText.indexOf(norm) >= 0)) return;
              var curActive = doc.activeElement || null;
              if (isOtherEl(curActive)) return;
              prevActive = curActive;
              didFocusEd = false;
              runLexicalExec();
              restoreFocus();
            });
          }
        } else {
          try {
            if (isFn(doc.execCommand) && isFn(doc.createRange) && isFn(doc.getSelection)) {
              setFocusSel();
              if (doc.execCommand('insertText', false, text)) ok = true;
              restoreFocus();
            }
          } catch {}
        }
      }
      if (!ok) {
        if (text.indexOf('\n') >= 0 && isFn(doc.createElement) && isFn(doc.createTextNode) && isFn(ed.appendChild) && isFn(ed.removeChild)) {
          writeMultilineDom(doc, ed, text);
        } else {
          ed.textContent = text;
        }
        if ('__lexicalTextContent' in ed) { try { ed.__lexicalTextContent = text; } catch {} }
        var InputEv = pickCtor(win, 'InputEvent') || pickCtor(win, 'Event');
        if (isFn(InputEv) && isFn(ed.dispatchEvent)) {
          ed.dispatchEvent(new InputEv('input', { bubbles: true, data: text, inputType: 'insertReplacementText' }));
        }
      }
      return true;
    } catch { return false; }
  }

  var domApi = {
    readEditorPlainText: readEditorPlainText, writeEditorPlainText: writeEditorPlainText,
    stripForSave: stripForSave, isEmptyText: isEmptyText, sanitizeScopeId: sanitizeScopeId,
    safeLocation: safeLocation, resolveDraftScopeKey: resolveDraftScopeKey,
    findComposers: findComposers, findComposer: findComposer, isVisible: isVisible, isExcluded: isExcluded,
  };
  G.__agPrismComposerDraftsDom = domApi;
  if (typeof window !== 'undefined' && window && window !== G) window.__agPrismComposerDraftsDom = domApi;
  if (typeof module === 'object' && module.exports) module.exports = domApi;
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
