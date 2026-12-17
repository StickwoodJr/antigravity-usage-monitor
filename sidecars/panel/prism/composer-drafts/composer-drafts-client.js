/**
 * Ported & adapted from Obsidian Prism (`vendor/composer-drafts/composer-drafts-client.js`) by @RMvdesi (GPL-3.0-only).
 * Modified on 2026-12-09 for antigravity-usage-monitor.
 */
// Obsidian Prism -- Ch25 Composer Draft Persistence Client
// 纯文本草稿跨重启保存：clientId+rev 隔离、用户编辑意图门禁、URL 先变补删与队列级补偿重试
(function (root) {
  'use strict';
  var G = root || (typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : null);
  if (!G) return;
  var dom = (typeof window !== 'undefined' && window && window.__agPrismComposerDraftsDom) ||
    G.__agPrismComposerDraftsDom ||
    (typeof require === 'function' ? require('./composer-drafts-dom.js') : null);
  if (!dom) return;

  var readEditorPlainText = dom.readEditorPlainText, writeEditorPlainText = dom.writeEditorPlainText;
  var stripForSave = dom.stripForSave, isEmptyText = dom.isEmptyText;
  var resolveDraftScopeKey = dom.resolveDraftScopeKey, findComposers = dom.findComposers;

  var BINDING_NAME = '__agPrismComposerDraftsRpc';
  var RPC_TIMEOUT_MS = 6000, DEBOUNCE_MS = 250, DELETE_RETRY_MS = 150, USER_INTENT_WINDOW_MS = 1500, HOME_SUBMIT_TTL_MS = 3000;
  var CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  // @host-compat composerEditor
  var SEND_SEL = '[data-testid="input-send-button"],[data-testid="send-button"],button[aria-label*="Send" i],button[type="submit"]';
  var SIDEBAR_SEL = '[data-testid="conversation-list-sidebar"],[data-testid="sidebar-split"]';

  var isFn = (val) => typeof val === 'function';
  var isStr = (val) => typeof val === 'string';
  var T = (fn, ms) => { try { return typeof setTimeout === 'function' ? setTimeout(fn, ms) : 0; } catch { return 0; } };
  var CT = (id) => { try { if (id) clearTimeout(id); } catch {} };
  var noop = () => {};
  var isHomeScope = (k) => Boolean(k && k.indexOf('home:') === 0);
  var isConvScope = (k) => Boolean(k && k.indexOf('c:') === 0);

  function buildClientId(nowMs, customId) {
    if (isStr(customId) && CLIENT_ID_RE.test(customId)) return customId;
    var stamp = Math.abs(Math.floor(Number(nowMs()) || 0)).toString(36);
    return (stamp + '_' + (Math.random().toString(36).slice(2, 8) || '0')).slice(0, 64);
  }

  function createBridge(win) {
    var seq = 0, disposed = false, pending = new Map();
    var resolve = (id, res) => {
      var entry = pending.get(Number(id));
      if (!entry) return false;
      pending.delete(Number(id)); CT(entry.timer); entry.resolve(res);
      return true;
    };
    var call = (action, payload, timeoutMs) => {
      if (disposed) return Promise.resolve({ ok: false, error: 'bridge_disposed' });
      var fn = (win && isFn(win[BINDING_NAME])) ? win[BINDING_NAME] : (typeof G[BINDING_NAME] === 'function' ? G[BINDING_NAME] : null);
      if (!isFn(fn)) return Promise.resolve({ ok: false, error: 'bridge_offline' });
      var id = ++seq, ms = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : RPC_TIMEOUT_MS;
      return new Promise((resFn) => {
        var timer = T(() => resolve(id, { ok: false, error: 'rpc_timeout' }), ms);
        if (timer && timer.unref) timer.unref();
        pending.set(id, { resolve: resFn, timer: timer });
        try { fn(JSON.stringify({ id: id, action: action, payload: payload || {} })); }
        catch (err) { resolve(id, { ok: false, error: 'rpc_throw', message: String((err && err.message) || err) }); }
      });
    };
    var clearPending = (reason) => {
      pending.forEach((entry) => { CT(entry.timer); try { entry.resolve({ ok: false, error: reason || 'cancelled' }); } catch {} });
      pending.clear();
    };
    return { call: call, resolve: resolve, clearPending: clearPending, dispose: () => { disposed = true; clearPending('bridge_disposed'); } };
  }

  function classifyKeyDown(ev) {
    if (!ev || ev.isComposing || ev.keyCode === 229 || !isStr(ev.key) || !ev.key) return 0;
    var rawKey = ev.key, lower = rawKey.toLowerCase();
    if (lower === 'backspace' || lower === 'delete') return 2;
    if (ev.ctrlKey || ev.metaKey) {
      if (ev.altKey) return 0;
      if (lower === 'x' || lower === 'z') return 2;
      return (lower === 'v' || lower === 'y') ? 1 : 0;
    }
    if (ev.altKey) return 0;
    return (lower === 'enter' || rawKey.length === 1) ? 1 : 0;
  }

  function isDeletionBeforeInput(ev) {
    var inputType = String((ev && ev.inputType) || '');
    if (/^delete/i.test(inputType) || inputType === 'insertFromCut' || inputType === 'historyUndo' || inputType === 'historyRedo') return true;
    if (inputType === 'insertReplacementText') return !ev || ev.data === '' || ev.data == null;
    return Boolean(ev && 'data' in ev && ev.data === '' && (!inputType || /^insert/i.test(inputType)));
  }

  function createRuntime(env) {
    var opts = env && typeof env === 'object' ? env : {};
    var win = opts.window || opts.win || G;
    var doc = opts.document || opts.doc || (win && win.document) || null;
    if (!doc) return null;

    var nowMs = isFn(opts.now) ? opts.now : () => Date.now();
    var clientId = buildClientId(nowMs, opts.clientId);
    var ownedBridge = (!opts.bridge && !isFn(opts.call)) ? createBridge(win) : null;
    if (ownedBridge) {
      [win, G].forEach((target) => {
        if (!target) return;
        try { target.__agPrismComposerDraftsBridge = ownedBridge; } catch {}
        try { target.__agPrismComposerDraftsResolve = ownedBridge.resolve; } catch {}
      });
    }
    var callBridge = (action, payload, ms) => {
      if (isFn(opts.bridge && opts.bridge.call)) return Promise.resolve(opts.bridge.call(action, payload, ms));
      if (isFn(opts.call)) return Promise.resolve(opts.call(action, payload, ms));
      return ownedBridge.call(action, payload, ms);
    };

    var destroyed = false, active = false;
    var instances = new Map(), scopeQueues = new Map(), retryTimers = new Set();
    var globalCleanups = [], domBusUnsub = null, routeTimer = 0, unsubHistory = null;
    var nextBindGen = 1, routeEpoch = 0, lastRouteUrl = '', cachedDocCid = null, cachedDocNode = null, homeSI = null;
    var isEdEmpty = (ed) => isEmptyText(readEditorPlainText(ed));
    var getMO = () => (win && win.MutationObserver) || G.MutationObserver || null;
    var notEdTarget = (ev, ed) => { var target = ev && ev.target; return Boolean(target && target !== ed && !(ed.contains && ed.contains(target))); };

    function getScopeQueue(scopeKey) {
      var queue = scopeQueues.get(scopeKey);
      if (!queue) { queue = { rev: 0, latestWriteRev: 0, inFlight: 0, tail: Promise.resolve() }; scopeQueues.set(scopeKey, queue); }
      return queue;
    }

    function enqueueScopeOp(scopeKey, isWrite, snapRef, runFn) {
      var queue = getScopeQueue(scopeKey);
      var settle = () => { queue.inFlight = Math.max(0, queue.inFlight - 1); };
      var exec = () => {
        if (destroyed) return Promise.resolve({ ok: false, error: 'destroyed' });
        if (isWrite && snapRef && snapRef.rev < queue.latestWriteRev) return Promise.resolve({ ok: true, skippedStale: true });
        queue.inFlight += 1;
        var raw;
        try { raw = Promise.resolve(runFn()); } catch (err) { raw = Promise.reject(err); }
        return raw.then((res) => { settle(); return res; }, (err) => { settle(); throw err; });
      };
      var chained = queue.inFlight === 0 ? exec() : queue.tail.catch(noop).then(exec);
      queue.tail = chained.catch(noop);
      return chained;
    }

    function clearRetryTimers() { retryTimers.forEach(CT); retryTimers.clear(); }
    function readRouteUrl() { var loc = dom.safeLocation(win, doc); return loc ? (loc.pathname + loc.search + loc.hash) : ''; }
    function clrDocCid() { cachedDocCid = null; cachedDocNode = null; }
    function liveDocCid() {
      if (cachedDocCid === false) return false;
      if (!cachedDocCid) return null;
      var node = cachedDocNode && typeof WeakRef === 'function' && cachedDocNode instanceof WeakRef ? cachedDocNode.deref() : cachedDocNode;
      if (!node || node.isConnected === false || (isFn(dom.isExcluded) && dom.isExcluded(node)) ||
          dom.sanitizeScopeId(node.getAttribute && node.getAttribute('data-cascade-id')) !== cachedDocCid) {
        clrDocCid();
        return null;
      }
      return cachedDocCid;
    }
    function isConvUrl() {
      var loc = dom.safeLocation(win, doc);
      return Boolean(loc && /\/c\/([a-zA-Z0-9_-]+)/.test(loc.pathname + loc.hash));
    }
    function activeHomeSI() {
      if (!homeSI) return null;
      if (homeSI.hadNonEmptyText !== true || (nowMs() - homeSI.at) > HOME_SUBMIT_TTL_MS) { homeSI = null; return null; }
      return homeSI;
    }
    function flushHomeClear(convOnly) {
      var hi = activeHomeSI();
      if (!hi || (convOnly && !isConvUrl())) return;
      if (hi.ed && hi.ed.isConnected === false) hi.unmounted = true;
      if (!hi.clearedToEmpty && !hi.unmounted) return;
      var sc = hi.scopeKey; homeSI = null; deleteScopeImmediately(null, sc);
    }
    function onSidebarClick(ev) {
      var t = ev && ev.target, el = t && t.nodeType === 3 ? t.parentElement : t;
      if (!homeSI || !el || !isFn(el.closest) || el.closest(SEND_SEL)) return;
      if (el.closest(SIDEBAR_SEL)) homeSI = null;
    }
    function syncUrlEpoch() {
      var curUrl = readRouteUrl();
      if (curUrl === lastRouteUrl) return false;
      lastRouteUrl = curUrl; routeEpoch += 1; clrDocCid(); return true;
    }
    var cfgOn = (cfg) => Boolean(cfg && (cfg.composerDrafts === 'on' || cfg.composerDrafts === true));
    function track(bucket, el, type, handler, capture) {
      if (!el || !isFn(el.addEventListener)) return;
      el.addEventListener(type, handler, Boolean(capture));
      bucket.push(() => { try { el.removeEventListener(type, handler, Boolean(capture)); } catch {} });
    }
    function flushCleanups(bucket) { while (bucket.length) { try { bucket.pop()(); } catch {} } }
    function clearInstTimer(inst, key) { CT(inst[key]); inst[key] = 0; }
    function clearDeleteProbe(inst) { clearInstTimer(inst, 'deleteTimer'); inst.pendingDeleteProbe = null; }
    function clearDebounce(inst) { clearInstTimer(inst, 'debounceTimer'); }
    function hasUserDeleteIntent(inst) {
      return Boolean(inst && (inst.pendingDeleteProbe || (inst.lastUserEditAt > 0 && (nowMs() - inst.lastUserEditAt) <= USER_INTENT_WINDOW_MS)));
    }
    function makeSnap(scopeKey, text, empty) {
      return { scopeKey: scopeKey, text: text, empty: empty, updatedAt: nowMs(), consumed: false };
    }
    function scheduleMicroAndTimer(inst, timerKey, delayMs, fn) {
      CT(inst[timerKey]);
      Promise.resolve().then(fn);
      inst[timerKey] = T(function () { inst[timerKey] = 0; fn(); }, delayMs);
    }

    function applyConfirmedWrite(inst, snap) {
      if (!inst || inst.disposed) return;
      inst.lastConfirmedText = snap.empty ? '' : snap.text;
      inst.knownHasDraft = !snap.empty;
      if (inst.dirtySnapshot === snap) inst.dirty = false;
    }
    function markSnapDirty(inst, snap, queue, targetRev) {
      if (targetRev !== queue.latestWriteRev || !inst || inst.disposed) return;
      snap.consumed = false;
      if (!inst.dirtySnapshot || inst.dirtySnapshot === snap) { inst.dirty = true; inst.dirtySnapshot = snap; }
    }

    function scheduleDeleteRetry(inst, snap, queue, payload, targetRev) {
      if (snap.retried || destroyed || queue.latestWriteRev !== targetRev) return;
      snap.retried = true;
      var timerId = 0;
      timerId = T(() => {
        if (timerId) retryTimers.delete(timerId);
        if (destroyed || queue.latestWriteRev !== targetRev) return;
        runWriteRpc(inst, snap, queue, 'drafts-delete', payload, targetRev);
      }, DELETE_RETRY_MS);
      if (timerId) { if (timerId.unref) timerId.unref(); retryTimers.add(timerId); }
    }

    function runWriteRpc(inst, snap, queue, action, payload, targetRev) {
      snap.consumed = true;
      var onFail = () => {
        if (targetRev !== queue.latestWriteRev) return;
        if (snap.empty && !snap.retried && !destroyed) scheduleDeleteRetry(inst, snap, queue, payload, targetRev);
        else markSnapDirty(inst, snap, queue, targetRev);
      };
      return enqueueScopeOp(snap.scopeKey, true, { rev: targetRev }, () => callBridge(action, payload)).then((res) => {
        if (targetRev !== queue.latestWriteRev) return;
        if (res && res.ok !== false && res.stale !== true) { applyConfirmedWrite(inst, snap); return; }
        if (res && res.stale === true) return;
        onFail();
      }).catch(onFail);
    }

    function commitSnapshot(inst, snap) {
      if (!snap || !snap.scopeKey || snap.consumed || destroyed) return;
      if ((!snap.empty && snap.text === inst.lastConfirmedText && !inst.dirty) || (snap.empty && inst.lastConfirmedText === '' && !inst.dirty && !inst.knownHasDraft)) return;
      var queue = getScopeQueue(snap.scopeKey), targetRev = ++queue.rev;
      snap.rev = targetRev; queue.latestWriteRev = targetRev;
      var action = snap.empty ? 'drafts-delete' : 'drafts-upsert';
      var payload = snap.empty
        ? { scopeKey: snap.scopeKey, clientId: clientId, rev: targetRev }
        : { scopeKey: snap.scopeKey, text: snap.text, updatedAt: snap.updatedAt || nowMs(), clientId: clientId, rev: targetRev };
      runWriteRpc(inst, snap, queue, action, payload, targetRev);
    }

    function canCommitEmptyDelete(inst) {
      if (destroyed || !active || !inst || inst.disposed || inst.isApplying) return false;
      if (inst.dirtySnapshot && inst.dirtySnapshot.empty && inst.dirtySnapshot.consumed) return false;
      if (!inst.boundScopeKey || !inst.editor || inst.editor.isConnected === false) return false;
      if (routeEpoch !== inst.boundEpoch || getLiveScope(inst) !== inst.boundScopeKey) return false;
      if (!hasUserDeleteIntent(inst) || !isEdEmpty(inst.editor)) return false;
      return Boolean(inst.pendingDeleteProbe || inst.lastConfirmedText !== '' || inst.dirty || inst.knownHasDraft);
    }

    function flushInstance(inst) {
      if (!inst) return;
      clearDebounce(inst);
      if (checkEmptiedNow(inst)) return;
      if (inst.dirty && inst.dirtySnapshot && inst.dirtySnapshot.scopeKey === inst.boundScopeKey) commitSnapshot(inst, inst.dirtySnapshot);
    }

    function getLiveScope(inst) { return inst && inst.editor ? resolveDraftScopeKey(doc, win, inst.rootEl, inst.editor, instances.size || 1, liveDocCid()) : null; }
    function ensureFreshBinding(inst) {
      if (!inst || destroyed || !active) return null;
      var curLive = getLiveScope(inst);
      if (curLive && curLive !== inst.boundScopeKey) { refreshTargets(); return instances.get(inst.editor) || null; }
      return inst;
    }

    function scheduleInstanceSave(inst) {
      inst = ensureFreshBinding(inst);
      if (destroyed || !active || !inst || inst.disposed || inst.isApplying) return;
      var text = stripForSave(readEditorPlainText(inst.editor));
      if (nowMs() < inst.suppressEchoUntil && text === inst.lastConfirmedText) return;
      inst.suppressEchoUntil = 0; inst.lastUserEditAt = nowMs();
      var empty = isEmptyText(text);
      if (!empty) clearDeleteProbe(inst);
      if (inst.submitIntent && inst.submitIntent.ed === inst.editor && inst.submitIntent.scopeKey === inst.boundScopeKey && inst.submitIntent.gen === inst.bindGen) {
        if (empty) inst.submitIntent.clearedToEmpty = true;
        else if ((nowMs() - inst.submitIntent.at) > 50) inst.submitIntent = null;
      }
      if (homeSI && homeSI.scopeKey === inst.boundScopeKey) {
        if (empty) homeSI.clearedToEmpty = true;
        else if ((nowMs() - homeSI.at) > 50) homeSI = null;
      }
      var snap = makeSnap(inst.boundScopeKey, text, empty);
      inst.dirty = true; inst.dirtySnapshot = snap; clearDebounce(inst);
      if (empty) { clearDeleteProbe(inst); commitSnapshot(inst, snap); return; }
      inst.debounceTimer = T(() => { inst.debounceTimer = 0; commitSnapshot(inst, snap); }, DEBOUNCE_MS);
    }

    function commitDeleteScope(inst, scopeKey) {
      if (inst) clearDebounce(inst);
      var snap = makeSnap(scopeKey, '', true);
      if (inst) { inst.dirty = true; inst.dirtySnapshot = snap; }
      commitSnapshot(inst || { lastConfirmedText: '', dirty: true, knownHasDraft: true, disposed: true }, snap);
    }

    function deleteScopeImmediately(inst, scopeKey) {
      if (!scopeKey || destroyed || (inst && inst.submitDeletedScope === scopeKey)) return;
      if (inst) inst.submitDeletedScope = scopeKey;
      if (homeSI && homeSI.scopeKey === scopeKey) homeSI = null;
      commitDeleteScope(inst, scopeKey);
    }

    function verifyEmptyAfterDelete(inst, probe) {
      if (!probe || !probe.hadNonEmptyText || destroyed || !active || !inst || inst.disposed || inst.isApplying) return;
      if (inst.pendingDeleteProbe !== probe || inst.editor !== probe.ed || inst.editor.isConnected === false) return;
      if (inst.bindGen !== probe.gen || inst.boundScopeKey !== probe.scope || routeEpoch !== probe.epoch) return;
      if (getLiveScope(inst) !== probe.scope) return;
      if (!isEdEmpty(inst.editor) || (inst.lastConfirmedText === '' && !inst.dirty && !inst.knownHasDraft)) return;
      inst.pendingDeleteProbe = null; commitDeleteScope(inst, probe.scope);
    }

    function scheduleDeleteProbe(inst) {
      if (destroyed || !active || !inst || inst.disposed || inst.isApplying) return;
      if (isEdEmpty(inst.editor)) return;
      var expectedScope = getLiveScope(inst) || inst.boundScopeKey, expectedGen = inst.bindGen, expectedEpoch = routeEpoch;
      if (!expectedScope || expectedScope !== inst.boundScopeKey) return;
      clearDebounce(inst);
      var probe = { ed: inst.editor, scope: expectedScope, gen: expectedGen, epoch: expectedEpoch, hadNonEmptyText: true };
      inst.pendingDeleteProbe = probe;
      scheduleMicroAndTimer(inst, 'deleteTimer', 25, () => { verifyEmptyAfterDelete(inst, probe); });
    }

    function isConfirmedHomeRedirect(inst, expectedScope, nextScope, edCleared) {
      var si = inst && inst.submitIntent;
      return Boolean(
        si && expectedScope && expectedScope.indexOf('home:') === 0 && nextScope && nextScope.indexOf('c:') === 0 &&
        si.ed === inst.editor && si.scopeKey === expectedScope && si.gen === inst.bindGen &&
        si.hadNonEmptyText === true && (edCleared || si.clearedToEmpty) && (nowMs() - si.at) <= 1200
      );
    }

    function verifySubmitCleared(inst, expectedScope, expectedGen) {
      if (destroyed || !active || !inst || inst.disposed) return;
      if (inst.boundScopeKey !== expectedScope || (expectedGen && inst.bindGen !== expectedGen)) return;
      var edEmpty = isEdEmpty(inst.editor);
      if (edEmpty && inst.submitIntent && inst.submitIntent.scopeKey === expectedScope && inst.submitIntent.gen === expectedGen) {
        inst.submitIntent.clearedToEmpty = true;
      }
      if (edEmpty && homeSI && homeSI.scopeKey === expectedScope) {
        homeSI.clearedToEmpty = true;
      }
      var curLive = getLiveScope(inst);
      if (curLive && curLive !== expectedScope) {
        if (isConfirmedHomeRedirect(inst, expectedScope, curLive, edEmpty)) deleteScopeImmediately(inst, expectedScope);
        refreshTargets(); return;
      }
      if (edEmpty) deleteScopeImmediately(inst, expectedScope);
    }

    var seenSubmitEvents = typeof WeakSet === 'function' ? new WeakSet() : null;
    function onSubmitIntent(inst, ev) {
      if (!ev || !inst || inst.disposed || (seenSubmitEvents && seenSubmitEvents.has(ev))) return;
      if (ev.type === 'keydown') {
        if (ev.key !== 'Enter' || ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey || ev.isComposing || ev.keyCode === 229) return;
        if (notEdTarget(ev, inst.editor)) return;
      }
      if (seenSubmitEvents) { try { seenSubmitEvents.add(ev); } catch {} }
      inst = ensureFreshBinding(inst);
      if (!inst || inst.disposed) return;
      var expectedScope = inst.boundScopeKey, expectedGen = inst.bindGen;
      var hadNonEmpty = !isEmptyText(stripForSave(readEditorPlainText(inst.editor)));
      inst.submitIntent = hadNonEmpty ? { ed: inst.editor, scopeKey: expectedScope, gen: expectedGen, hadNonEmptyText: true, clearedToEmpty: false, at: nowMs() } : null;
      if (hadNonEmpty && isHomeScope(expectedScope)) {
        homeSI = { ed: inst.editor, scopeKey: expectedScope, hadNonEmptyText: true, clearedToEmpty: false, unmounted: false, at: nowMs() };
      } else if (!hadNonEmpty && homeSI && homeSI.scopeKey === expectedScope) {
        homeSI = null;
      }
      inst.submitDeletedScope = '';
      scheduleMicroAndTimer(inst, 'submitTimer', 30, function () { verifySubmitCleared(inst, expectedScope, expectedGen); });
    }

    function canLoadDraft(inst, includeFailed) {
      var st = inst && inst.loadState;
      return Boolean(inst && inst.boundScopeKey && (st === 'idle' || (includeFailed && st === 'failed')) &&
        !inst.dirty && !inst.isApplying && isEdEmpty(inst.editor));
    }

    function loadInstanceDraft(inst) {
      if (!inst || !inst.boundScopeKey || destroyed || !active || inst.disposed || inst.loadState === 'loading') return;
      var reqScope = inst.boundScopeKey, reqGen = inst.bindGen, reqEpoch = routeEpoch;
      inst.loadState = 'loading';
      enqueueScopeOp(reqScope, false, null, () => callBridge('drafts-load', { scopeKey: reqScope })).then((res) => {
        if (destroyed || !active || inst.disposed || inst.bindGen !== reqGen) return;
        var curLive = getLiveScope(inst);
        if (routeEpoch !== reqEpoch || curLive !== reqScope) { inst.loadState = 'idle'; refreshTargets(); return; }
        if (!res || res.ok === false) { inst.loadState = 'failed'; return; }
        var text = isStr(res.text) ? res.text : '';
        if (!text || inst.boundScopeKey !== reqScope || inst.dirty || inst.isApplying || !isEdEmpty(inst.editor)) {
          inst.loadState = 'loaded'; return;
        }
        inst.isApplying = true;
        var wroteOk = false;
        try { wroteOk = Boolean(writeEditorPlainText(win, doc, inst.editor, text)); } catch {} finally { inst.isApplying = false; }
        if (wroteOk) {
          inst.lastConfirmedText = stripForSave(text);
          inst.knownHasDraft = true;
          inst.suppressEchoUntil = nowMs() + 40;
          inst.loadState = 'loaded';
        } else { inst.loadState = 'failed'; }
      }).catch(() => { if (!inst.disposed && inst.bindGen === reqGen) inst.loadState = 'failed'; });
    }

    function unbindInstance(inst, flush) {
      if (!inst) return;
      if (flush) flushInstance(inst);
      inst.disposed = true;
      clearDeleteProbe(inst);
      clearDebounce(inst);
      clearInstTimer(inst, 'submitTimer');
      flushCleanups(inst.cleanups);
      instances.delete(inst.editor);
    }

    function checkEmptiedNow(inst) {
      if (!canCommitEmptyDelete(inst)) return false;
      clearDeleteProbe(inst);
      commitDeleteScope(inst, inst.boundScopeKey);
      return true;
    }

    function mountInstance(rootEl, ed, scopeKey) {
      var inst = {
        rootEl: rootEl, editor: ed, boundScopeKey: scopeKey, bindGen: nextBindGen++, boundEpoch: routeEpoch,
        loadState: 'idle', dirty: false, dirtySnapshot: null, lastConfirmedText: '',
        knownHasDraft: false, suppressEchoUntil: 0, lastUserEditAt: 0,
        debounceTimer: 0, submitTimer: 0, deleteTimer: 0, submitIntent: null, submitDeletedScope: '',
        pendingDeleteProbe: null, isApplying: false, disposed: false, cleanups: [],
      };
      var onInput = () => { if (!inst.isApplying) scheduleInstanceSave(inst); };
      var onKeyDown = (ev) => {
        if (!ev || notEdTarget(ev, ed)) return;
        var keyKind = classifyKeyDown(ev);
        if (!inst.isApplying && keyKind > 0) inst.lastUserEditAt = nowMs();
        if (keyKind === 2) scheduleDeleteProbe(inst);
        onSubmitIntent(inst, ev);
      };
      var onDocSubmit = (ev) => {
        var target = ev && ev.target;
        if (!ev || (target && rootEl && target !== rootEl && !(rootEl.contains && rootEl.contains(target)) && !(target.contains && target.contains(ed)))) return;
        onSubmitIntent(inst, ev);
      };
      track(inst.cleanups, ed, 'beforeinput', (ev) => {
        if (inst.isApplying) return;
        inst.lastUserEditAt = nowMs();
        if (isDeletionBeforeInput(ev)) scheduleDeleteProbe(inst);
      });
      ['input', 'compositionend', 'paste'].forEach((evName) => { track(inst.cleanups, ed, evName, onInput); });
      track(inst.cleanups, ed, 'cut', () => {
        if (inst.isApplying) return;
        inst.lastUserEditAt = nowMs(); onInput(); scheduleDeleteProbe(inst);
      });
      track(inst.cleanups, ed, 'keyup', (ev) => {
        if (!ev || notEdTarget(ev, ed)) return;
        checkEmptiedNow(inst);
      });
      track(inst.cleanups, ed, 'blur', () => { flushInstance(inst); });
      [ed, doc].forEach((target) => { track(inst.cleanups, target, 'keydown', onKeyDown, true); });
      track(inst.cleanups, doc, 'submit', onDocSubmit, true);
      var EdMO = getMO();
      if (isFn(EdMO)) {
        try {
          var edMo = new EdMO(() => { checkEmptiedNow(inst); });
          edMo.observe(ed, { childList: true, subtree: true });
          inst.cleanups.push(() => { try { edMo.disconnect(); } catch {} });
        } catch {}
      }
      if (rootEl) {
        track(inst.cleanups, rootEl, 'click', (ev) => {
          var target = ev && ev.target;
          if (target && target.closest && target.closest(SEND_SEL)) onSubmitIntent(inst, ev);
        }, true);
      }
      instances.set(ed, inst);
      loadInstanceDraft(inst);
      return inst;
    }

    function refreshTargets() {
      if (destroyed || !active) return;
      syncUrlEpoch();
      clrDocCid();
      var pairs = findComposers(doc), nextMap = new Map(), firstConvScope = '';
      for (var idx = 0; idx < pairs.length; idx++) {
        var docOut = {};
        var sk = resolveDraftScopeKey(doc, win, pairs[idx].rootEl, pairs[idx].editor, pairs.length, liveDocCid(), docOut);
        if (sk) {
          nextMap.set(pairs[idx].editor, { rootEl: pairs[idx].rootEl, scopeKey: sk });
          if (!firstConvScope && sk.indexOf('c:') === 0) {
            firstConvScope = sk;
            if (docOut.cid && docOut.node) {
              cachedDocCid = docOut.cid;
              cachedDocNode = typeof WeakRef === 'function' ? new WeakRef(docOut.node) : docOut.node;
            }
          }
        }
      }
      if (pairs.length === 1 && !firstConvScope && cachedDocCid === null) cachedDocCid = false;
      var toConv = Boolean(firstConvScope || isConvUrl());
      var scopeChanged = false;
      instances.forEach((inst, ed) => {
        var next = nextMap.get(ed);
        if (!next || next.scopeKey !== inst.boundScopeKey || ed.isConnected === false) {
          if (next && next.scopeKey !== inst.boundScopeKey) scopeChanged = true;
          var oldScope = inst.boundScopeKey, targetScope = (next && next.scopeKey) || firstConvScope;
          var unmtd = Boolean(!next || ed.isConnected === false), emptyNow = isEdEmpty(ed), hi = activeHomeSI();
          if (hi && hi.scopeKey === oldScope) {
            if (unmtd) hi.unmounted = true;
            if (emptyNow) hi.clearedToEmpty = true;
          }
          var redirOk = isConfirmedHomeRedirect(inst, oldScope, targetScope, emptyNow) || Boolean(
            hi && isHomeScope(oldScope) && hi.scopeKey === oldScope &&
            (isConvScope(targetScope) || toConv) && (hi.clearedToEmpty || hi.unmounted || emptyNow)
          );
          if (redirOk) {
            unbindInstance(inst, false); deleteScopeImmediately(inst, oldScope);
          } else {
            if (hi && hi.scopeKey === oldScope && !unmtd && !emptyNow && !hi.clearedToEmpty) homeSI = null;
            unbindInstance(inst, true);
          }
        } else { inst.rootEl = next.rootEl; }
      });
      if (toConv) flushHomeClear(false);
      if (scopeChanged) routeEpoch += 1;
      nextMap.forEach((info, ed) => {
        var existing = instances.get(ed);
        if (!existing) mountInstance(info.rootEl, ed, info.scopeKey);
        else if (canLoadDraft(existing, false)) loadInstanceDraft(existing);
      });
    }

    function flushAllDirty() { instances.forEach(flushInstance); }
    function onVisibility() { try { if (doc.visibilityState === 'hidden' || doc.hidden === true) flushAllDirty(); } catch {} }
    function scheduleDomRefresh() { CT(routeTimer); routeTimer = T(() => { routeTimer = 0; if (!destroyed && active) refreshTargets(); }, 30); }

    function onRouteChange() {
      instances.forEach((inst) => {
        if (inst.pendingDeleteProbe && inst.pendingDeleteProbe.scope === inst.boundScopeKey &&
            !inst.disposed && !inst.isApplying && inst.editor && inst.editor.isConnected !== false &&
            isEdEmpty(inst.editor)) {
          commitDeleteScope(inst, inst.boundScopeKey);
        }
        clearDeleteProbe(inst);
      });
      syncUrlEpoch();
      flushHomeClear(true);
      scheduleDomRefresh();
    }

    function onHistNav() { if (!destroyed && active) onRouteChange(); }

    function patchHistory() {
      var H = win && win.history, sym = Symbol.for('agPrism.historyHook');
      if (unsubHistory || !H) return;
      var pFn = H.pushState, rFn = H.replaceState, pOk = isFn(pFn), rOk = isFn(rFn);
      if (!pOk && !rOk) return;
      var hook = win[sym];
      if (!hook || ((!pOk || pFn !== hook.wrapPush) && (!rOk || rFn !== hook.wrapReplace))) {
        hook = { origPush: pOk ? pFn : null, origReplace: rOk ? rFn : null, wrapPush: null, wrapReplace: null, listeners: new Set() };
        var wrap = (orig) => orig ? function () {
          var res = orig.apply(this, arguments);
          Array.from(hook.listeners).forEach((fn) => { try { fn(); } catch {} });
          return res;
        } : null;
        try {
          if ((hook.wrapPush = wrap(hook.origPush))) H.pushState = hook.wrapPush;
          if ((hook.wrapReplace = wrap(hook.origReplace))) H.replaceState = hook.wrapReplace;
        } catch { return; }
        win[sym] = hook;
      }
      hook.listeners.add(onHistNav);
      unsubHistory = () => {
        hook.listeners.delete(onHistNav);
        if (!hook.listeners.size) {
          try {
            if (hook.origPush && H.pushState === hook.wrapPush) H.pushState = hook.origPush;
            if (hook.origReplace && H.replaceState === hook.wrapReplace) H.replaceState = hook.origReplace;
          } catch {}
          if (win[sym] === hook) delete win[sym];
        }
      };
    }

    function onDomMut(recs) {
      if (cachedDocCid === false || (Array.isArray(recs) && recs.some((r) => r && r.type === 'attributes'))) clrDocCid();
      scheduleDomRefresh();
    }

    function subscribeDom() {
      if (destroyed || domBusUnsub) return;
      var bus = (win && (win.__agPrismDomBus || win.__agDomBus)) || G.__agPrismDomBus || null;
      if (bus && isFn(bus.subscribe)) {
        try {
          domBusUnsub = bus.subscribe('composer-drafts-dom', onDomMut, {
            doc: doc, win: win, priority: 'low', throttleMs: 120, ignoreEditor: true,
            observeOptions: { childList: true, subtree: true, attributes: true, attributeFilter: ['data-cascade-id'] },
          });
          return;
        } catch { domBusUnsub = null; }
      }
      var MO = getMO();
      if (!MO) return;
      try {
        var curMo = new MO(onDomMut);
        curMo.observe((doc.documentElement || doc.body), { childList: true, subtree: true, attributes: true, attributeFilter: ['data-cascade-id'] });
        domBusUnsub = () => { try { curMo.disconnect(); } catch {} };
      } catch {}
    }

    function retryPendingLoad() {
      if (destroyed || !active) return 0;
      refreshTargets();
      var retried = 0;
      instances.forEach((inst) => { if (canLoadDraft(inst, true)) { retried += 1; loadInstanceDraft(inst); } });
      return retried;
    }

    function start() {
      active = true; lastRouteUrl = readRouteUrl();
      [['pagehide', flushAllDirty], ['beforeunload', flushAllDirty], ['popstate', onRouteChange], ['hashchange', onRouteChange]].forEach((pair) => {
        track(globalCleanups, win, pair[0], pair[1]);
      });
      track(globalCleanups, doc, 'visibilitychange', onVisibility);
      track(globalCleanups, doc, 'click', onSidebarClick, true);
      subscribeDom(); patchHistory(); refreshTargets();
    }

    function stop() {
      active = false; clrDocCid(); homeSI = null;
      instances.forEach((inst) => { unbindInstance(inst, true); });
      clearRetryTimers(); flushCleanups(globalCleanups);
      if (domBusUnsub) { try { domBusUnsub(); } catch {} domBusUnsub = null; }
      CT(routeTimer); routeTimer = 0;
      if (unsubHistory) { try { unsubHistory(); } catch {} unsubHistory = null; }
    }

    function sync(nextCfg) {
      if (destroyed) return getStatus();
      var cfg = nextCfg || opts.config || null;
      if (cfg && !cfgOn(cfg)) { stop(); return getStatus(); }
      if (!active) start(); else retryPendingLoad();
      return getStatus();
    }

    function getStatus() { return { status: destroyed ? 'destroyed' : (active ? 'active' : 'idle') }; }
    function getDebugState() {
      var keys = [];
      instances.forEach((inst) => { keys.push(inst.boundScopeKey); });
      return { destroyed: destroyed, status: getStatus().status, active: active, clientId: clientId, scopeKey: keys[0] || '', scopeKeys: keys, hasTarget: instances.size > 0, instanceCount: instances.size };
    }
    function destroy() {
      if (destroyed) return;
      stop(); destroyed = true; scopeQueues.clear();
      if (ownedBridge) ownedBridge.dispose();
    }

    if ((opts.config && cfgOn(opts.config)) || opts.enabled) start();
    return {
      sync: sync, destroy: destroy, retryPendingLoad: retryPendingLoad, getStatus: getStatus, getDebugState: getDebugState,
      refreshTarget: () => { if (!destroyed && active) refreshTargets(); return getDebugState(); },
      __prismCodeHash: '',
    };
  }

  G.__agPrismComposerDraftsFactory = createRuntime;
  if (typeof window !== 'undefined' && window && window !== G) window.__agPrismComposerDraftsFactory = createRuntime;
  if (typeof module === 'object' && module.exports) {
    module.exports = {
      createRuntime: createRuntime, resolveDraftScopeKey: resolveDraftScopeKey,
      readEditorPlainText: readEditorPlainText, writeEditorPlainText: writeEditorPlainText,
      findComposer: dom.findComposer, findComposers: findComposers,
      isEmptyText: isEmptyText, sanitizeScopeId: dom.sanitizeScopeId,
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
