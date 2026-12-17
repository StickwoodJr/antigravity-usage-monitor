import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateRawSync } from 'node:zlib';

import { canonicalizeEntryPointPath, isDirectEntryScript } from '../shared/entry-guard.mjs';
import { buildOfficialQuotaPools, selectVisibleQuotaPools } from '../backend/quota-pools.mjs';
import { isOneShotCliParentCommand } from '../mcp-entry.mjs';
import { extractZipWithNodeBuiltin, hasNonEmptyCoreAssets } from '../backend/plugin-updater.mjs';

function loadBrowserIife(relPath, globalKey) {
  const code = readFileSync(new URL(relPath, import.meta.url), 'utf8');
  const sandbox = { console, Math, Date, Number, String, Boolean, Array, Object, RegExp, Set, Map, JSON, Promise, setTimeout, clearTimeout, queueMicrotask };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox, { filename: relPath });
  return sandbox[globalKey];
}

function makeTestZipBuffer(files) {
  // Minimal valid PKZIP (STORE or DEFLATE) builder for testing extractZipWithNodeBuiltin
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  let crcTable = null;
  const crc32 = (buf) => {
    if (!crcTable) {
      crcTable = new Uint32Array(256);
      for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crcTable[i] = c >>> 0;
      }
    }
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };

  for (const { name, content, deflate = false } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const compBuf = deflate ? deflateRawSync(rawBuf) : rawBuf;
    const method = deflate ? 8 : 0;
    const crc = crc32(rawBuf);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, compBuf);
    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('H11: isDirectEntryScript resolves POSIX symlinks and Windows extended-prefix/casing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'um-h11-'));
  try {
    const realFile = join(dir, 'mcp-entry.mjs');
    const linkFile = join(dir, 'linked-mcp-entry.mjs');
    writeFileSync(realFile, 'export {};\n');
    symlinkSync(realFile, linkFile);

    assert.equal(isDirectEntryScript(pathToFileURL(realFile).href, linkFile), true);
    assert.equal(isDirectEntryScript(pathToFileURL(linkFile).href, realFile), true);

    const winCanon = canonicalizeEntryPointPath('\\\\?\\C:\\Users\\Alice\\Plugin\\mcp-entry.mjs', {
      platform: 'win32',
      realpathSyncFn: (p) => p,
    });
    assert.equal(winCanon, 'c:\\users\\alice\\plugin\\mcp-entry.mjs');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H12: writeEditorPlainText skips sync execCommand fallback when Lexical prevents default paste', () => {
  const dom = loadBrowserIife('../prism/composer-drafts/composer-drafts-dom.js', '__agPrismComposerDraftsDom');
  let execCalls = 0;
  let pasteCalls = 0;
  const fakeDoc = {
    activeElement: null,
    body: {},
    documentElement: {},
    execCommand() {
      execCalls += 1;
      return true;
    },
    createRange: () => ({ selectNodeContents() {} }),
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
  };
  const fakeEd = {
    isConnected: true,
    getAttribute: (k) => (k === 'data-lexical-editor' ? 'true' : null),
    textContent: '',
    childNodes: [],
    focus() {},
    blur() {},
    dispatchEvent(ev) {
      pasteCalls += 1;
      ev.defaultPrevented = true;
      // Simulate Lexical async commit occurring on microtask before fallback runs
      Promise.resolve().then(() => {
        fakeEd.textContent = 'hello draft';
      });
      return false;
    },
  };
  const fakeWin = {
    DataTransfer: class {
      setData() {}
    },
    ClipboardEvent: class {
      constructor(type, init) {
        this.type = type;
        this.clipboardData = init?.clipboardData;
        this.defaultPrevented = false;
      }
    },
  };

  const ok = dom.writeEditorPlainText(fakeWin, fakeDoc, fakeEd, 'hello draft');
  assert.equal(ok, true);
  assert.equal(pasteCalls, 1);
  assert.equal(execCalls, 0, 'Must not synchronously call execCommand and double-insert text');
});

test('H12: isVisible rejects zero-sized elements', () => {
  const dom = loadBrowserIife('../prism/composer-drafts/composer-drafts-dom.js', '__agPrismComposerDraftsDom');
  const hiddenZero = {
    isConnected: true,
    hidden: false,
    style: {},
    closest: () => null,
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
  };
  assert.equal(dom.isVisible(hiddenZero), false);
});

test('2A.1: pricing-catalog.json includes GPT-6.3/6.2 models and preserves fork StickwoodJr URLs', () => {
  const catalog = JSON.parse(readFileSync(new URL('../../../pricing-catalog.json', import.meta.url), 'utf8'));
  assert.equal(catalog.pricing['gpt-6.3-astra']?.family, 'GPT');
  assert.equal(catalog.pricing['gpt-6.2-astra']?.family, 'GPT');
  assert.equal(catalog.pricing['gpt-6.2-sol']?.family, 'GPT');
  assert.match(catalog.releaseUrl, /StickwoodJr\/antigravity-usage-monitor/);
  assert.match(catalog.downloadUrl, /StickwoodJr\/antigravity-usage-monitor/);
});

test('2A.4: selectVisibleQuotaPools omits unentitled empty Claude & GPT pool on Gemini-only plans', () => {
  const futureReset = new Date(Date.now() + 3600_000).toISOString();
  const { quotaPoolsMap } = buildOfficialQuotaPools(
    {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.85, resetTime: futureReset }],
        },
      ],
    },
    []
  );
  const visible = selectVisibleQuotaPools(quotaPoolsMap);
  assert.deepEqual(
    visible.map((p) => p.poolKey),
    ['Gemini']
  );

  // Full outage (no usable pool) keeps fallback placeholders
  const { quotaPoolsMap: emptyMap } = buildOfficialQuotaPools(null, []);
  const fallbackVisible = selectVisibleQuotaPools(emptyMap);
  assert.deepEqual(
    fallbackVisible.map((p) => p.poolKey),
    ['Gemini', 'Claude & GPT']
  );
});

test('2A.6: isOneShotCliParentCommand detects headless agy -p calls and ignores interactive/hub sessions', () => {
  assert.equal(isOneShotCliParentCommand('/usr/local/bin/agy -p "summarize" --output-format json'), true);
  assert.equal(isOneShotCliParentCommand('antigravity-cli.exe --print "hi"'), true);
  assert.equal(isOneShotCliParentCommand('agy --hub -p "x"'), false);
  assert.equal(isOneShotCliParentCommand('agy'), false);
});

test('2A.7: extractZipWithNodeBuiltin extracts STORE and DEFLATE archives with CRC verification', () => {
  const dir = mkdtempSync(join(tmpdir(), 'um-zip-'));
  try {
    const zipBuf = makeTestZipBuffer([
      { name: 'plugin/plugin.json', content: '{"version":"1.6.5"}', deflate: false },
      { name: 'plugin/sidecars/panel/main.mjs', content: 'export const ok = true;\n'.repeat(20), deflate: true },
    ]);
    const zipPath = join(dir, 'bundle.zip');
    const outDir = join(dir, 'out');
    writeFileSync(zipPath, zipBuf);

    const res = extractZipWithNodeBuiltin(zipPath, outDir, { zipBuffer: zipBuf });
    assert.equal(res.extractedFiles, 2);
    assert.equal(readFileSync(join(outDir, 'plugin', 'plugin.json'), 'utf8'), '{"version":"1.6.5"}');
    assert.match(readFileSync(join(outDir, 'plugin', 'sidecars', 'panel', 'main.mjs'), 'utf8'), /export const ok = true/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('2A.7: hasNonEmptyCoreAssets rejects missing or 0-byte core assets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'um-assets-'));
  try {
    mkdirSync(join(dir, 'sidecars', 'panel'), { recursive: true });
    writeFileSync(join(dir, 'plugin.json'), '{"version":"1.6.5"}');
    writeFileSync(join(dir, 'sidecars', 'panel', 'main.mjs'), 'export {};\n');
    writeFileSync(join(dir, 'sidecars', 'panel', 'app.js'), 'console.log(1);\n');
    writeFileSync(join(dir, 'sidecars', 'panel', 'styles.css'), 'body{}\n');
    writeFileSync(join(dir, 'sidecars', 'panel', 'index.html'), '<html></html>\n');
    assert.equal(hasNonEmptyCoreAssets(dir), true);

    writeFileSync(join(dir, 'sidecars', 'panel', 'app.js'), '');
    assert.equal(hasNonEmptyCoreAssets(dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('2B.6: usage-core detects neon/helix/orchestrator camps as Gemini', () => {
  const usageCore = loadBrowserIife('../prism/usage-core.js', '__agCsUsageCore');
  const groups = [
    { id: 'gemini', name: 'Gemini', windows: { '5h': { remaining: 0.7 } } },
    { id: 'claude', name: 'Claude / GPT', windows: { '5h': { remaining: 0.9 } } },
  ];
  assert.equal(usageCore.chooseQuotaGroup(groups, ['gemini-4-neon-xhigh'])?.id, 'gemini');
  assert.equal(usageCore.chooseQuotaGroup(groups, ['gemini-4-helix'])?.id, 'gemini');
  assert.equal(usageCore.chooseQuotaGroup(groups, ['orchestrator'])?.id, 'gemini');
});
