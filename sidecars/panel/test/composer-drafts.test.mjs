/**
 * Ch25 Composer Draft Persistence tests (adapted from Obsidian Prism v1.0.9 for antigravity-usage-monitor).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

import {
  buildPrismComposerDraftsExpression,
  COMPOSER_DRAFTS_REMOVE_EXPRESSION,
} from '../prism/prism-bundler.mjs';
import {
  ComposerDraftsStore,
  DRAFTS_MAX_CHARS,
  DRAFTS_MAX_ENTRIES,
  DRAFTS_MAX_FILE_BYTES,
  DRAFTS_STORE_FILENAME,
} from '../backend/composer-drafts-store.mjs';
import {
  DRAFTS_RPC_ALLOWED_ACTIONS,
  DRAFTS_RPC_BINDING,
  DRAFTS_RPC_MAX_PAYLOAD_BYTES,
  handleComposerDraftsBinding,
  serializeJsonForEval,
} from '../backend/composer-drafts-rpc.mjs';
import {
  mapPrismPatchToSettingsPatch,
  mapSettingsToPrismRuntimeConfig,
} from '../shared/settings-normalization.mjs';
import {
  createDefaultSettingsObject,
  normalizeFullSettings,
} from '../backend/settings-schema.mjs';

const domSrc = fs.readFileSync(
  new URL('../prism/composer-drafts/composer-drafts-dom.js', import.meta.url),
  'utf8'
);
const clientSrc = fs.readFileSync(
  new URL('../prism/composer-drafts/composer-drafts-client.js', import.meta.url),
  'utf8'
);
const clientModule = { exports: {} };
const clientSandbox = {
  globalThis: null,
  window: undefined,
  URLSearchParams,
  setTimeout,
  clearTimeout,
  console,
  module: clientModule,
  exports: clientModule.exports,
  require: (id) => {
    if (String(id).includes('composer-drafts-dom')) return clientSandbox.__agPrismComposerDraftsDom;
    throw new Error(`Unexpected require: ${id}`);
  },
};
clientSandbox.globalThis = clientSandbox;
vm.runInNewContext(domSrc, clientSandbox, { filename: 'composer-drafts-dom.js' });
vm.runInNewContext(clientSrc, clientSandbox, { filename: 'composer-drafts-client.js' });
const client = clientModule.exports;

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readRaw(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function canSymlink(dir) {
  const target = path.join(dir, 'symlink-target.txt');
  const link = path.join(dir, 'symlink-probe.txt');
  try {
    fs.writeFileSync(target, 'x', 'utf8');
    fs.symlinkSync(target, link, 'file');
    fs.unlinkSync(link);
    fs.unlinkSync(target);
    return true;
  } catch {
    try {
      fs.unlinkSync(target);
    } catch {}
    return false;
  }
}

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function flushMicrotasks() {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}

function fakeEvent(type, props = {}) {
  return {
    type,
    bubbles: true,
    composedPath: () => [props.target],
    preventDefault() {},
    stopPropagation() {},
    ...props,
  };
}

function createFakeEnv({ pathname = '/c/abc', search = '', hash = '', excludedEditor = false } = {}) {
  const actions = [];
  const loads = [];
  const winHandlers = new Map();
  const docHandlers = new Map();
  const editorHandlers = new Map();
  const rootHandlers = new Map();

  const excludedNode = { isExcluded: true };
  const editor = {
    tagName: 'TEXTAREA',
    value: '',
    hidden: false,
    isConnected: true,
    style: {},
    selectionStart: 0,
    selectionEnd: 0,
    closest: (sel) => (excludedEditor && String(sel).includes('side-question-panel') ? excludedNode : null),
    getAttribute: () => null,
    setAttribute: () => {},
    contains: (n) => n === editor,
    addEventListener(type, fn) {
      (editorHandlers.get(type) || editorHandlers.set(type, []).get(type)).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = editorHandlers.get(type) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatchEvent(ev) {
      for (const fn of [...(editorHandlers.get(ev.type) || [])]) fn(ev);
      return true;
    },
  };

  const root = {
    tagName: 'DIV',
    hidden: false,
    isConnected: true,
    style: {},
    closest: () => null,
    getAttribute: () => null,
    contains: (n) => n === editor,
    querySelectorAll: (sel) =>
      String(sel).includes('textarea') || String(sel).includes('contenteditable')
        ? excludedEditor
          ? []
          : [editor]
        : [],
    addEventListener(type, fn) {
      (rootHandlers.get(type) || rootHandlers.set(type, []).get(type)).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = rootHandlers.get(type) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatchEvent: () => true,
  };

  const doc = {
    hidden: false,
    visibilityState: 'visible',
    documentElement: { isConnected: true },
    addEventListener(type, fn) {
      (docHandlers.get(type) || docHandlers.set(type, []).get(type)).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = docHandlers.get(type) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    querySelectorAll: (sel) =>
      String(sel).includes('agent-input-box') || String(sel).includes('agentSidePanelInputBox')
        ? [root]
        : [],
    querySelector: () => null,
  };

  const location = { pathname, search, hash };
  const win = {
    location,
    document: doc,
    Event: function FakeEvent(type, init) {
      return fakeEvent(type, init || {});
    },
    InputEvent: function FakeInputEvent(type, init) {
      return fakeEvent(type, init || {});
    },
    MutationObserver: null,
    history: { pushState() {}, replaceState() {} },
    addEventListener(type, fn) {
      (winHandlers.get(type) || winHandlers.set(type, []).get(type)).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winHandlers.get(type) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatchEvent(typeOrEv) {
      const type = typeof typeOrEv === 'string' ? typeOrEv : typeOrEv.type;
      for (const fn of [...(winHandlers.get(type) || [])]) {
        fn(typeof typeOrEv === 'string' ? fakeEvent(type) : typeOrEv);
      }
      return true;
    },
  };
  Object.defineProperty(win, 'document', { value: doc, enumerable: true });

  const call = (action, payload) => {
    actions.push({ action, payload });
    if (action === 'drafts-load') {
      return new Promise((resolve) => {
        loads.push({ scopeKey: payload.scopeKey, resolve });
      });
    }
    return Promise.resolve({ ok: true });
  };

  return {
    win,
    doc,
    root,
    editor,
    actions,
    call,
    takeLoad(scopeKey) {
      const idx = loads.findIndex((l) => l.scopeKey === scopeKey && !l.taken);
      if (idx < 0) return null;
      loads[idx].taken = true;
      return loads[idx];
    },
    typeInto(text) {
      editor.value = text;
      editor.dispatchEvent(fakeEvent('input', { target: editor }));
    },
  };
}

test('1. Off-state is strictly 0 B, on-state builds vm-valid expression with reuse retryPendingLoad', () => {
  const defaults = createDefaultSettingsObject();
  assert.equal(defaults.prismComposerDrafts, 'off');
  assert.equal(mapSettingsToPrismRuntimeConfig(defaults).composerDrafts, 'off');
  assert.equal(buildPrismComposerDraftsExpression({ composerDrafts: 'off' }), '');
  assert.equal(buildPrismComposerDraftsExpression({}), '');

  const patched = mapPrismPatchToSettingsPatch({ composerDrafts: true });
  assert.equal(patched.prismComposerDrafts, 'on');
  assert.equal(normalizeFullSettings({ prismComposerDrafts: 'on' }).prismComposerDrafts, 'on');

  const onExpr = buildPrismComposerDraftsExpression({ composerDrafts: 'on', language: 'en' });
  assert.ok(Buffer.byteLength(onExpr, 'utf8') > 0);
  assert.doesNotThrow(() => new vm.Script(onExpr));
  assert.doesNotThrow(() => new vm.Script(COMPOSER_DRAFTS_REMOVE_EXPRESSION));
  assert.ok(onExpr.includes('__agPrismComposerDrafts'));
  assert.ok(onExpr.includes('retryPendingLoad'));
});

test('2. ComposerDraftsStore: atomic 0o600 write, prototype-pollution filtering, and scope validation', () => {
  const dir = makeTmpDir('um-drafts-store-');
  try {
    const file = path.join(dir, DRAFTS_STORE_FILENAME);
    const store = new ComposerDraftsStore({ filePath: file });

    store.upsert('c:1', 'hello', 1000);
    const raw = readRaw(file);
    assert.equal(raw.version, 1);
    assert.equal(raw.entries['c:1'].text, 'hello');
    assert.equal(raw.entries['c:1'].updatedAt, 1000);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }

    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        entries: {
          __proto__: { text: 'evil', updatedAt: 1 },
          constructor: { text: 'evil', updatedAt: 1 },
          prototype: { text: 'evil', updatedAt: 1 },
          'c:1': { text: 'safe', updatedAt: 2 },
        },
      }),
      'utf8'
    );
    const loaded = store.load('c:1');
    assert.equal(loaded.text, 'safe');
    assert.equal(Object.prototype.hasOwnProperty.call(store.entries, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(store.entries, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(store.entries, 'prototype'), false);
    assert.equal({}.text, undefined);

    assert.deepEqual(store.upsert('', 'x'), { ok: false, error: 'invalid_scope_key' });
    assert.deepEqual(store.load('bad key with spaces'), {
      ok: false,
      error: 'invalid_scope_key',
      text: '',
      found: false,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. ComposerDraftsStore enforces 32 KB char cap, 80-entry LRU eviction, 1 MiB file cap, and oversize recovery', () => {
  const dir = makeTmpDir('um-drafts-limits-');
  try {
    const file = path.join(dir, DRAFTS_STORE_FILENAME);
    const store = new ComposerDraftsStore({ filePath: file });

    store.upsert('c:big', 'x'.repeat(40000), 1);
    assert.equal(store.load('c:big').text.length, DRAFTS_MAX_CHARS);

    for (let i = 0; i < 90; i++) store.upsert(`c:${i}`, `draft-${i}`, 1000 + i);
    const raw = readRaw(file);
    const keys = Object.keys(raw.entries);
    assert.equal(keys.length, DRAFTS_MAX_ENTRIES);
    assert.equal(Object.prototype.hasOwnProperty.call(raw.entries, 'c:0'), false);
    assert.ok(Object.prototype.hasOwnProperty.call(raw.entries, 'c:89'));

    const sizeDir = makeTmpDir('um-drafts-bytes-');
    try {
      const file2 = path.join(sizeDir, DRAFTS_STORE_FILENAME);
      const store2 = new ComposerDraftsStore({ filePath: file2 });
      for (let i = 0; i < 45; i++) store2.upsert(`c:${i}`, 'y'.repeat(DRAFTS_MAX_CHARS), 2000 + i);
      assert.ok(fs.statSync(file2).size <= DRAFTS_MAX_FILE_BYTES);
    } finally {
      fs.rmSync(sizeDir, { recursive: true, force: true });
    }

    const overDir = makeTmpDir('um-drafts-oversize-');
    try {
      const overFile = path.join(overDir, DRAFTS_STORE_FILENAME);
      fs.writeFileSync(overFile, 'x'.repeat(DRAFTS_MAX_FILE_BYTES + 2048), 'utf8');
      const recoverStore = new ComposerDraftsStore({ filePath: overFile });
      const rec = recoverStore.upsert('c:recovered', 'fresh draft', 500);
      assert.equal(rec.ok, true);
      assert.equal(recoverStore.load('c:recovered').text, 'fresh draft');
      assert.ok(fs.statSync(overFile).size <= DRAFTS_MAX_FILE_BYTES);
    } finally {
      fs.rmSync(overDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. Multi-window writes merge on disk and symlinks are refused on read/write/purge', async (t) => {
  const dir = makeTmpDir('um-drafts-multi-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, DRAFTS_STORE_FILENAME);
  const winA = new ComposerDraftsStore({ filePath: file });
  const winB = new ComposerDraftsStore({ filePath: file });

  winA.upsert('c:1', 'typed in A', 100);
  winB.upsert('home:proj%20alpha', 'typed in B', 200);

  assert.equal(new ComposerDraftsStore({ filePath: file }).load('c:1').text, 'typed in A');
  assert.equal(winA.load('home:proj%20alpha').text, 'typed in B');
  assert.equal(winB.load('c:1').text, 'typed in A');

  winB.delete('c:1');
  assert.equal(new ComposerDraftsStore({ filePath: file }).load('home:proj%20alpha').text, 'typed in B');

  const linkDir = makeTmpDir('um-drafts-link-');
  t.after(() => fs.rmSync(linkDir, { recursive: true, force: true }));
  if (!(await canSymlink(linkDir))) {
    t.skip('symlink creation not permitted');
    return;
  }
  const target = path.join(linkDir, 'target.json');
  fs.writeFileSync(target, JSON.stringify({ version: 1, entries: {} }), 'utf8');
  const link = path.join(linkDir, DRAFTS_STORE_FILENAME);
  fs.symlinkSync(target, link, 'file');
  const linkStore = new ComposerDraftsStore({ filePath: link });

  assert.throws(() => linkStore.load('c:1'), /symbolic link|non-regular/i);
  assert.throws(() => linkStore.upsert('c:1', 'x'), /symbolic link|non-regular/i);
  assert.throws(() => linkStore.purgeDraftsSync(), /symbolic link|non-regular/i);
  assert.equal(fs.existsSync(target), true);
});

test('5. handleComposerDraftsBinding enforces disabled/size/actions, XSS-safe eval reply, and secret redaction', async (t) => {
  const dir = makeTmpDir('um-drafts-rpc-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ComposerDraftsStore({ filePath: path.join(dir, DRAFTS_STORE_FILENAME) });
  const replies = [];
  let enabled = true;

  assert.equal(DRAFTS_RPC_BINDING, '__agPrismComposerDraftsRpc');
  assert.ok(DRAFTS_RPC_ALLOWED_ACTIONS.has('drafts-load'));

  const evalReply = (id, resObj) => {
    const code = `window.__agPrismComposerDraftsResolve?.(${Number(id)}, ${serializeJsonForEval(resObj)})`;
    replies.push(code);
  };

  const res = await handleComposerDraftsBinding({
    payload: JSON.stringify({
      id: 7,
      action: 'drafts-upsert',
      payload: { scopeKey: 'c:1', text: '</script><b>x</b>' },
    }),
    isEnabled: () => enabled,
    getStore: () => store,
    reply: evalReply,
  });
  assert.equal(res.ok, true);
  assert.equal(replies.length, 1);
  assert.ok(replies[0].includes('__agPrismComposerDraftsResolve?.(7'));
  assert.equal(replies[0].includes('</script>'), false);

  const load = await handleComposerDraftsBinding({
    payload: JSON.stringify({ id: 8, action: 'drafts-load', payload: { scopeKey: 'c:1' } }),
    isEnabled: () => enabled,
    getStore: () => store,
    reply: evalReply,
  });
  assert.equal(load.text, '</script><b>x</b>');

  enabled = false;
  const disabled = await handleComposerDraftsBinding({
    payload: JSON.stringify({ id: 9, action: 'drafts-load', payload: { scopeKey: 'c:1' } }),
    isEnabled: () => enabled,
    getStore: () => store,
    reply: evalReply,
  });
  assert.deepEqual(disabled, { ok: false, error: 'composer_drafts_disabled' });

  enabled = true;
  const oversize = await handleComposerDraftsBinding({
    payload: 'x'.repeat(DRAFTS_RPC_MAX_PAYLOAD_BYTES + 16),
    isEnabled: () => enabled,
    getStore: () => store,
    reply: evalReply,
  });
  assert.equal(oversize, undefined);

  const unknown = await handleComposerDraftsBinding({
    payload: JSON.stringify({ id: 10, action: 'drafts-hack', payload: {} }),
    isEnabled: () => enabled,
    getStore: () => store,
    reply: evalReply,
  });
  assert.equal(unknown.ok, false);

  const redacted = await handleComposerDraftsBinding({
    payload: JSON.stringify({ id: 11, action: 'drafts-upsert', payload: { scopeKey: 'c:1', text: 'x' } }),
    isEnabled: () => enabled,
    getStore: () => ({
      upsertAsync() {
        throw new Error('failed with Bearer sk-ant-secret1234567890 token');
      },
    }),
    reply: evalReply,
  });
  assert.equal(redacted.ok, false);
  assert.equal(redacted.error.includes('sk-ant-secret1234567890'), false);
});

test('6. Client runtime excludes /btw panels, debounces saves, discards stale loads, and handles contenteditable + split panes', async () => {
  const exclEnv = createFakeEnv({ excludedEditor: true });
  const exclRt = client.createRuntime({
    window: exclEnv.win,
    document: exclEnv.doc,
    call: exclEnv.call,
    config: { composerDrafts: 'on' },
  });
  assert.equal(exclEnv.actions.length, 0);
  exclRt.destroy();

  const env = createFakeEnv({ pathname: '/c/abc' });
  const runtime = client.createRuntime({
    window: env.win,
    document: env.doc,
    call: env.call,
    config: { composerDrafts: 'on' },
  });
  await flushMicrotasks();
  const initialLoad = env.takeLoad('c:abc');
  assert.ok(initialLoad);
  initialLoad.resolve({ ok: true, text: '', found: false });
  await flushMicrotasks();

  env.typeInto('hello composer');
  await wait(320);
  const upsert = env.actions.filter((a) => a.action === 'drafts-upsert').pop();
  assert.equal(upsert?.payload?.scopeKey, 'c:abc');
  assert.equal(upsert?.payload?.text, 'hello composer');

  env.editor.value = '';
  env.win.location.pathname = '/c/abc2';
  runtime.refreshTarget();
  await flushMicrotasks();
  const staleLoad = env.takeLoad('c:abc2');
  env.win.location.pathname = '/c/xyz';
  runtime.refreshTarget();
  await flushMicrotasks();
  const nextLoad = env.takeLoad('c:xyz');
  staleLoad.resolve({ ok: true, text: 'STALE DRAFT' });
  await flushMicrotasks();
  assert.equal(env.editor.value, '');
  nextLoad.resolve({ ok: true, text: 'ACTIVE DRAFT' });
  await flushMicrotasks();
  assert.equal(env.editor.value, 'ACTIVE DRAFT');
  runtime.destroy();

  // Split pane isolation + contenteditable write
  const ceEd = {
    tagName: 'DIV',
    hidden: false,
    isConnected: true,
    style: {},
    childNodes: [],
    firstChild: null,
    closest: () => null,
    getAttribute: () => null,
    contains: () => false,
    appendChild(n) {
      this.childNodes.push(n);
      this.firstChild = this.childNodes[0] || null;
      return n;
    },
    removeChild(n) {
      const i = this.childNodes.indexOf(n);
      if (i >= 0) this.childNodes.splice(i, 1);
      this.firstChild = this.childNodes[0] || null;
      return n;
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
  const fakeDoc = {
    activeElement: null,
    body: {},
    documentElement: {},
    createElement: (tag) => ({
      nodeType: 1,
      tagName: tag.toUpperCase(),
      childNodes: [],
      appendChild(n) {
        this.childNodes.push(n);
        return n;
      },
    }),
    createTextNode: (txt) => ({ nodeType: 3, textContent: txt }),
  };
  assert.equal(client.writeEditorPlainText({}, fakeDoc, ceEd, 'row A\n\nrow C'), true);
  assert.equal(client.readEditorPlainText(ceEd), 'row A\n\nrow C');
});
