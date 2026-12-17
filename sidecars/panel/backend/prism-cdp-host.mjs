/**
 * Persistent CDP Host Manager for Obsidian Prism UI channels (prism-cdp-host.mjs).
 * - Strictly read-only DevToolsActivePort discovery (never patches shortcuts, Registry, argv.json, app.asar, or relaunches Antigravity)
 * - Target.setDiscoverTargets push event watcher + persistent per-page CDP sessions with reload persistence
 * - Top-level main-frame executionContextId verification rejecting sub-iframe RPC calls
 * - Lazy OmniServer (127.0.0.1:0) and WallpaperService (0o600 config in DATA_DIR) lifecycle management
 *
 * Adapted for antigravity-usage-monitor (GPL-3.0-only) on 2026-11-26.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import {
  buildPrismChannel1Expression,
  buildPrismComposerDraftsExpression,
  buildPrismHomeStudioExpression,
  buildPrismHostPerfExpression,
  buildPrismMascotExpression,
  buildPrismOmniExpression,
  buildPrismSettingsExpression,
  buildPrismWallpaperExpression,
  buildRefreshConfigExpression,
  COMPOSER_DRAFTS_REMOVE_EXPRESSION,
  HOME_STUDIO_REMOVE_EXPRESSION,
  HOST_PERF_REMOVE_EXPRESSION,
  MASCOT_REMOVE_EXPRESSION,
  OMNI_REMOVE_EXPRESSION,
  WALLPAPER_REMOVE_EXPRESSION,
} from '../prism/prism-bundler.mjs';
import { OmniServer } from '../prism/omni/omni-server.mjs';
import { createWallpaperService } from '../prism/wallpaper/wallpaper-service.mjs';
import { ComposerDraftsStore, resolveComposerDraftsStorePath } from './composer-drafts-store.mjs';
import {
  DRAFTS_RPC_BINDING,
  handleComposerDraftsBinding,
  serializeJsonForEval,
} from './composer-drafts-rpc.mjs';
import {
  mapPrismPatchToSettingsPatch,
  mapSettingsToPrismRuntimeConfig,
} from '../shared/settings-normalization.mjs';
import { WINDOW_BRIDGE_ENDPOINT_KEY, WINDOW_BRIDGE_KEY } from '../shared/window-bridge-protocol.mjs';
import { setPrismBridgeHooks } from './api-actions.mjs';
import {
  DATA_DIR,
  SETTINGS_FILE,
  loadSettings,
  normalizeFullSettings,
  saveJson,
} from './config.mjs';
import { resolveEndpointContext } from './endpoint-registry.mjs';
import { recordBackendPerfSpan } from './perf-telemetry-store.mjs';
import { buildPrismHomeSnapshot, warmRemoteSidecarHomeSnapshot } from './prism-home-adapter.mjs';
import { resolveDevToolsPortCandidates } from './window-bridge.mjs';

function persistNormalizedSettings(rawSettings) {
  const normalized = normalizeFullSettings(rawSettings);
  saveJson(SETTINGS_FILE, normalized);
  return normalized;
}

const FALLBACK_DEVTOOLS_PORT = 9222;
const CDP_HTTP_TIMEOUT_MS = 1200;
const CDP_PORT_PROBE_TIMEOUT_MS = 350;

/**
 * Pure top-level main-frame verification helper for `Runtime.bindingCalled` events.
 * Rejects any binding invocation whose `executionContextId` does not belong to the tracked
 * default main-frame execution context set.
 *
 * @param {{ executionContextId?: number }} eventParams
 * @param {string} mainFrameId
 * @param {Set<number>} allowedContextIds
 * @returns {boolean}
 */
export function isAllowedMainFrameBindingEvent(eventParams, mainFrameId, allowedContextIds) {
  const ctxId = eventParams?.executionContextId;
  if (!Number.isInteger(ctxId) || !(allowedContextIds instanceof Set)) return false;
  if (mainFrameId === '') {
    // Allow only if the caller explicitly tracked the context ID before frame tree resolved
    return allowedContextIds.has(ctxId);
  }
  return allowedContextIds.has(ctxId);
}

/**
 * Resolves active CDP HTTP port candidates strictly read-only via DevToolsActivePort files
 * and standard fallback port probe (never touches OS shortcuts, Registry, argv.json, or launches IDE).
 */
function findReadOnlyDevToolsPorts() {
  const found = [];
  const seen = new Set();
  for (const filePath of resolveDevToolsPortCandidates()) {
    try {
      const content = fs.readFileSync(filePath, 'utf8').trim();
      const firstLine = content.split(/\r?\n/, 1)[0].trim();
      const port = Number.parseInt(firstLine, 10);
      if (Number.isInteger(port) && port > 0 && port <= 65535 && !seen.has(port)) {
        seen.add(port);
        found.push(port);
      }
    } catch {
      // Missing or unreadable DevToolsActivePort candidate
    }
  }
  if (!seen.has(FALLBACK_DEVTOOLS_PORT)) {
    found.push(FALLBACK_DEVTOOLS_PORT);
  }
  return found;
}

async function fetchLocalJson(url, timeoutMs = CDP_HTTP_TIMEOUT_MS) {
  const ac = new AbortController();
  const tm = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(tm);
  }
}

export function isHostTargetCandidate(target) {
  if (!target || target.type !== 'page') return false;
  const wsUrl = String(target.webSocketDebuggerUrl || '');
  if (!wsUrl) return false;
  if (String(target.parentId || '').trim()) return false;
  const rawUrl = String(target.url || '').trim();
  const url = rawUrl.toLowerCase();
  const title = String(target.title || '').trim();
  if (/^(?:devtools:\/\/|data:|chrome:|chrome-extension:|edge:|blob:|plugin:|vscode-webview:)/.test(url)) {
    return false;
  }
  if (/sharedprocess/i.test(url)) {
    return false;
  }
  if (/[?&]extension(?:View|Variant)=/i.test(rawUrl)) {
    return false;
  }
  if (
    /^(?:untitled|launchpad|usage(?:\s*&\s*speed)?\s*monitor)$/i.test(title) ||
    /\/launchpad(?:\.html)?(?:[?#]|$)/i.test(url)
  ) {
    return false;
  }
  if (/^https?:/.test(url)) {
    const m = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/[^?#]*)?/i.exec(url);
    if (!m) return false;
    if (/^\/(?:viewer(?:\/|$)|sandbox(?:\/|$)|stream(?:\/|$)|api(?:\/|$)|launchpad(?:\.html)?(?:\/|$))/.test((m[1] || '/').toLowerCase())) {
      return false;
    }
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'http:' && parsed.searchParams.has('conversationId')) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

class MinimalCdpSocket {
  constructor(wsUrl, { onEvent = null, onClose = null } = {}) {
    this.wsUrl = wsUrl;
    this.onEvent = onEvent;
    this.onClose = onClose;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
  }

  async connect(timeoutMs = 2500) {
    if (typeof globalThis.WebSocket === 'function') {
      const ws = new globalThis.WebSocket(this.wsUrl);
      this.ws = ws;
      await new Promise((resolve, reject) => {
        const tm = setTimeout(() => {
          try { ws.close(); } catch {}
          reject(new Error('CDP connect timeout'));
        }, timeoutMs);
        ws.addEventListener('open', () => { clearTimeout(tm); resolve(); }, { once: true });
        ws.addEventListener('error', (err) => { clearTimeout(tm); reject(err?.error || new Error('CDP websocket error')); }, { once: true });
      });
      ws.addEventListener('message', (ev) => this._handleIncomingText(String(ev.data || '')));
      ws.addEventListener('close', () => this._handleClosed());
      return;
    }

    // Zero-dependency RFC6455 loopback fallback for Node < 22 without global WebSocket
    const u = new URL(this.wsUrl);
    const key = crypto.randomBytes(16).toString('base64');
    await new Promise((resolve, reject) => {
      let settled = false;
      const tm = setTimeout(() => {
        if (!settled) { settled = true; req.destroy(); reject(new Error('CDP connect timeout')); }
      }, timeoutMs);
      const req = http.request({
        hostname: u.hostname,
        port: Number(u.port || 80),
        path: `${u.pathname}${u.search}`,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': key,
        },
      });
      req.on('upgrade', (_res, socket, head) => {
        if (settled) { socket.destroy(); return; }
        settled = true;
        clearTimeout(tm);
        let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
        const rawWs = {
          readyState: 1,
          send: (text) => {
            const payload = Buffer.from(String(text), 'utf8');
            const mask = crypto.randomBytes(4);
            let hdr;
            if (payload.length < 126) {
              hdr = Buffer.alloc(6);
              hdr[0] = 0x81;
              hdr[1] = 0x80 | payload.length;
              mask.copy(hdr, 2);
            } else if (payload.length < 65536) {
              hdr = Buffer.alloc(8);
              hdr[0] = 0x81;
              hdr[1] = 0x80 | 126;
              hdr.writeUInt16BE(payload.length, 2);
              mask.copy(hdr, 4);
            } else {
              hdr = Buffer.alloc(14);
              hdr[0] = 0x81;
              hdr[1] = 0x80 | 127;
              hdr.writeBigUInt64BE(BigInt(payload.length), 2);
              mask.copy(hdr, 10);
            }
            const masked = Buffer.allocUnsafe(payload.length);
            for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
            socket.write(Buffer.concat([hdr, masked]));
          },
          close: () => { try { rawWs.readyState = 3; socket.destroy(); } catch {} },
        };
        this.ws = rawWs;
        socket.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length >= 2) {
            const b0 = buf[0];
            const b1 = buf[1];
            let len = b1 & 0x7f;
            let off = 2;
            if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
            else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
            const masked = (b1 & 0x80) !== 0;
            const mOff = masked ? off : 0;
            off += masked ? 4 : 0;
            if (buf.length < off + len) break;
            const frame = Buffer.from(buf.subarray(off, off + len));
            if (masked) for (let i = 0; i < len; i++) frame[i] ^= buf[mOff + (i & 3)];
            buf = buf.subarray(off + len);
            const opcode = b0 & 0x0f;
            if (opcode === 0x8) { rawWs.close(); break; }
            if (opcode === 0x9) {
              const pong = Buffer.alloc(2 + frame.length);
              pong[0] = 0x8a; pong[1] = 0x80 | Math.min(125, frame.length);
              try { socket.write(Buffer.from([0x8a, 0x80, 0, 0, 0, 0])); } catch {}
              continue;
            }
            if (opcode === 0x1 || opcode === 0x0) this._handleIncomingText(frame.toString('utf8'));
          }
        });
        socket.on('close', () => { rawWs.readyState = 3; this._handleClosed(); });
        socket.on('error', () => { rawWs.readyState = 3; this._handleClosed(); });
        resolve();
      });
      req.on('error', (err) => { if (!settled) { settled = true; clearTimeout(tm); reject(err); } });
      req.end();
    });
  }

  _handleIncomingText(rawText) {
    try {
      const msg = JSON.parse(rawText);
      if (msg && Number.isInteger(msg.id)) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          clearTimeout(p.tm);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP command failed'));
          else p.resolve(msg.result);
        }
      } else if (msg && typeof msg.method === 'string') {
        this.onEvent?.(msg.method, msg.params || {});
      }
    } catch {
      // Ignore malformed CDP frames
    }
  }

  _handleClosed() {
    this.closed = true;
    for (const [, p] of this.pending.entries()) {
      clearTimeout(p.tm);
      p.reject(new Error('CDP socket closed'));
    }
    this.pending.clear();
    this.onClose?.();
  }

  send(method, params = {}, timeoutMs = 4000) {
    if (!this.ws || this.closed || this.ws.readyState !== 1) {
      return Promise.reject(new Error('CDP socket not open'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const tm = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, tm });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(tm);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    this.closed = true;
    for (const [, p] of this.pending.entries()) {
      clearTimeout(p.tm);
      p.reject(new Error('CDP socket closed'));
    }
    this.pending.clear();
    try {
      this.ws?.close?.();
    } catch {}
    this.ws = null;
  }
}

/**
 * Creates the Obsidian Prism persistent CDP Host & Lazy Service Coordinator.
 *
 * @param {{
 *   onTargetEvent?: () => void,
 *   onOpenMonitor?: () => void,
 *   onSettingsUpdatedExternally?: (settings: object) => void,
 * }} [options]
 */
export function createPrismCdpHost(options = {}) {
  let stopped = false;
  let started = false;
  /** @type {Map<number, MinimalCdpSocket>} */
  const browserSockets = new Map();
  let rescanTimer = null;

  /** @type {Map<string, object>} */
  const pageSessions = new Map();

  let omniServer = null;
  let omniStartPromise = null;
  let wallpaperService = null;
  let composerDraftsStore = null;
  let broadcastPromise = null;
  let broadcastQueued = false;

  function ensureComposerDraftsStore() {
    if (stopped) return null;
    if (!composerDraftsStore) {
      composerDraftsStore = new ComposerDraftsStore();
    }
    return composerDraftsStore;
  }

  function getRuntimeConfig(settings = null) {
    const s = settings && typeof settings === 'object' ? settings : loadSettings();
    return mapSettingsToPrismRuntimeConfig(s);
  }

  async function ensureWallpaperService(forceCreate = false) {
    const rtCfg = getRuntimeConfig();
    if (!forceCreate && !rtCfg.wallpaperEnabled) {
      return null;
    }
    if (!wallpaperService) {
      wallpaperService = createWallpaperService({
        configPath: join(DATA_DIR, 'wallpaper.json'),
      });
    }
    return wallpaperService;
  }

  async function getWallpaperSnapshot(forceCreate = false) {
    const svc = await ensureWallpaperService(forceCreate);
    if (!svc) return { enabled: false, serverRunning: false, mediaPath: '' };
    return svc.getConfigSync();
  }

  async function ensureOmniServer(forceStart = false) {
    const rtCfg = getRuntimeConfig();
    if (!forceStart && rtCfg.omniModule === 'off') {
      return null;
    }
    if (omniServer && omniServer.running) {
      return omniServer.getServerInfo();
    }
    if (omniStartPromise) return omniStartPromise;
    omniStartPromise = (async () => {
      try {
        if (!omniServer) {
          omniServer = new OmniServer({ port: 0 });
        }
        return await omniServer.start();
      } catch {
        return null;
      } finally {
        omniStartPromise = null;
      }
    })();
    return omniStartPromise;
  }

  async function stopLazyServices() {
    if (omniServer) {
      const srv = omniServer;
      omniServer = null;
      await srv.stop().catch(() => {});
    }
    if (wallpaperService) {
      const ws = wallpaperService;
      wallpaperService = null;
      await Promise.resolve(ws.dispose()).catch(() => {});
    }
    if (composerDraftsStore) {
      const cds = composerDraftsStore;
      composerDraftsStore = null;
      await cds.shutdown().catch(() => {});
    }
  }

  async function evaluateOnSession(session, expr, timeoutMs = 4000) {
    if (!expr || session.closed || !session.socket) return null;
    try {
      const res = await session.socket.send(
        'Runtime.evaluate',
        {
          expression: expr,
          returnByValue: true,
          awaitPromise: false,
        },
        timeoutMs
      );
      return res?.result?.value ?? null;
    } catch {
      return null;
    }
  }

  async function resolveSessionRpc(session, globalFnName, id, resultObj) {
    if (!session || session.closed) return;
    const expr = `(() => { try { window[${JSON.stringify(globalFnName)}]?.(${JSON.stringify(id)}, ${serializeJsonForEval(resultObj)}); } catch {} })()`;
    await evaluateOnSession(session, expr, 8000);
  }

  async function syncLazyChannelsOnSession(session, runtimeCfg, { forceRemove = false } = {}) {
    if (!session || session.closed) return;
    if (!session.mountedLazyChannels) session.mountedLazyChannels = new Set();
    const tasks = [];

    if ((runtimeCfg.homeLayout || 'studio') === 'studio') {
      tasks.push(
        (async () => {
          const expr = buildPrismHomeStudioExpression(runtimeCfg);
          if (expr) {
            await evaluateOnSession(session, expr);
            session.mountedLazyChannels.add('homeStudio');
          }
        })()
      );
    } else if (forceRemove || session.mountedLazyChannels.has('homeStudio')) {
      tasks.push(
        evaluateOnSession(session, HOME_STUDIO_REMOVE_EXPRESSION).then(() => {
          session.mountedLazyChannels.delete('homeStudio');
        })
      );
    }

    if (runtimeCfg.mascot && runtimeCfg.mascot !== 'off') {
      tasks.push(
        (async () => {
          const expr = buildPrismMascotExpression(runtimeCfg);
          if (expr) {
            await evaluateOnSession(session, expr);
            session.mountedLazyChannels.add('mascot');
          }
        })()
      );
    } else if (forceRemove || session.mountedLazyChannels.has('mascot')) {
      tasks.push(
        evaluateOnSession(session, MASCOT_REMOVE_EXPRESSION).then(() => {
          session.mountedLazyChannels.delete('mascot');
        })
      );
    }

    if (runtimeCfg.omniModule !== 'off') {
      tasks.push(
        (async () => {
          const meta = await ensureOmniServer(true);
          const expr = buildPrismOmniExpression(runtimeCfg, meta);
          if (expr) {
            await evaluateOnSession(session, expr);
            session.mountedLazyChannels.add('omni');
          }
        })()
      );
    } else if (forceRemove || session.mountedLazyChannels.has('omni')) {
      tasks.push(
        evaluateOnSession(session, OMNI_REMOVE_EXPRESSION).then(() => {
          session.mountedLazyChannels.delete('omni');
        })
      );
    }

    if (runtimeCfg.wallpaperEnabled) {
      tasks.push(
        (async () => {
          const wpSnap = await getWallpaperSnapshot(true);
          const expr = buildPrismWallpaperExpression(runtimeCfg, wpSnap);
          if (expr) {
            await evaluateOnSession(session, expr);
            session.mountedLazyChannels.add('wallpaper');
          }
        })()
      );
    } else if (session.settingsRequested) {
      tasks.push(
        (async () => {
          const wpSnap = await getWallpaperSnapshot(false);
          const expr = buildPrismWallpaperExpression(runtimeCfg, wpSnap, { forceForSettings: true });
          if (expr) {
            await evaluateOnSession(session, expr);
            session.mountedLazyChannels.add('wallpaper');
          }
        })()
      );
    } else if (forceRemove || session.mountedLazyChannels.has('wallpaper')) {
      tasks.push(
        evaluateOnSession(session, WALLPAPER_REMOVE_EXPRESSION).then(() => {
          session.mountedLazyChannels.delete('wallpaper');
        })
      );
    }

    if (runtimeCfg.composerDrafts === 'on' || runtimeCfg.composerDrafts === true) {
      tasks.push(
        (async () => {
          const expr = buildPrismComposerDraftsExpression(runtimeCfg);
          if (expr) {
            await evaluateOnSession(session, expr);
            session.mountedLazyChannels.add('composerDrafts');
          }
        })()
      );
    } else if (forceRemove || session.mountedLazyChannels.has('composerDrafts')) {
      tasks.push(
        evaluateOnSession(session, COMPOSER_DRAFTS_REMOVE_EXPRESSION).then(() => {
          session.mountedLazyChannels.delete('composerDrafts');
        })
      );
    }

    if (runtimeCfg.hostPerf === 'on' || runtimeCfg.hostPerf === true) {
      tasks.push(
        (async () => {
          const expr = buildPrismHostPerfExpression(runtimeCfg);
          if (expr) {
            await evaluateOnSession(session, expr);
            session.mountedLazyChannels.add('hostPerf');
          }
        })()
      );
    } else if (forceRemove || session.mountedLazyChannels.has('hostPerf')) {
      tasks.push(
        evaluateOnSession(session, HOST_PERF_REMOVE_EXPRESSION).then(() => {
          session.mountedLazyChannels.delete('hostPerf');
        })
      );
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  function registerNewDocumentScriptAsync(session, ch1) {
    if (stopped || !session || session.closed || !ch1?.expression) return;
    if (session.newDocCodeHash === ch1.codeHash) return;
    const prevId = session.newDocScriptId;
    session.newDocCodeHash = ch1.codeHash || null;
    void (async () => {
      try {
        if (prevId) {
          await session.socket
            .send('Page.removeScriptToEvaluateOnNewDocument', { identifier: prevId })
            .catch(() => {});
          if (session.newDocScriptId === prevId) session.newDocScriptId = null;
        }
        if (stopped || session.closed) return;
        const res = await session.socket.send('Page.addScriptToEvaluateOnNewDocument', {
          source: ch1.expression,
        });
        session.newDocScriptId = res?.identifier || null;
      } catch {
        if (session.newDocCodeHash === ch1.codeHash) {
          session.newDocCodeHash = null;
        }
      }
    })();
  }

  function injectAllChannelsIntoSession(session) {
    if (stopped || !session || session.closed) return Promise.resolve();
    const prev = session.injectChain || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (stopped || session.closed) return;
        const runtimeCfg = getRuntimeConfig();
        const ch1 = buildPrismChannel1Expression(runtimeCfg);
        await evaluateOnSession(session, ch1.expression);
        registerNewDocumentScriptAsync(session, ch1);
        await syncLazyChannelsOnSession(session, runtimeCfg, { forceRemove: false });
      });
    session.injectChain = next;
    return next;
  }

  async function handleBindingCall(session, params) {
    if (!isAllowedMainFrameBindingEvent(params, session.mainFrameId, session.allowedMainContextIds)) {
      return;
    }
    const perfT0 = performance.now();
    try {
    const name = String(params?.name || '');
    if (name === DRAFTS_RPC_BINDING) {
      if (stopped) return;
      const rtCfg = getRuntimeConfig();
      const enabled = rtCfg.composerDrafts === 'on' || rtCfg.composerDrafts === true;
      await handleComposerDraftsBinding({
        payload: params?.payload,
        isEnabled: () => !stopped && enabled,
        getStore: () => ensureComposerDraftsStore(),
        reply: async (id, resObj) => {
          if (stopped || !session || session.closed) return;
          const expr = `(() => { try { window.__agPrismComposerDraftsResolve?.(${Number(id)}, ${serializeJsonForEval(resObj)}); } catch {} })()`;
          await evaluateOnSession(session, expr);
        },
      });
      return;
    }
    let msg = null;
    try {
      msg = JSON.parse(String(params?.payload || '{}'));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (name === '__agPrismSetting') {
      if (msg.action === 'request-settings-panel') {
        session.settingsRequested = true;
        const runtimeCfg = getRuntimeConfig();
        const setExpr = buildPrismSettingsExpression(runtimeCfg);
        if (setExpr) await evaluateOnSession(session, setExpr);
        const wpSnap = await getWallpaperSnapshot(true);
        const wpExpr = buildPrismWallpaperExpression(runtimeCfg, wpSnap, { forceForSettings: true });
        if (wpExpr) await evaluateOnSession(session, wpExpr);
        return;
      }
      if (msg.action === 'request-home-studio-panel') {
        const runtimeCfg = getRuntimeConfig();
        const expr = buildPrismHomeStudioExpression(runtimeCfg);
        if (expr) await evaluateOnSession(session, expr);
        return;
      }
      let prismPatch = null;
      if (msg.action === 'patch-batch' && msg.entries && typeof msg.entries === 'object') {
        prismPatch = msg.entries;
      } else if (typeof msg.key === 'string') {
        prismPatch = { [msg.key]: msg.value };
      }
      if (prismPatch) {
        const mappedPatch = mapPrismPatchToSettingsPatch(prismPatch);
        if (Object.keys(mappedPatch).length > 0) {
          const updated = persistNormalizedSettings({ ...loadSettings(), ...mappedPatch });
          options.onSettingsUpdatedExternally?.(updated);
          await broadcastSettingsUpdate(updated);
        }
      }
      return;
    }

    if (name === '__agPrismHomeCall') {
      const reqId = msg.id;
      const input = msg.input && typeof msg.input === 'object' ? msg.input : {};
      if (input.action === 'open-monitor') {
        try {
          options.onOpenMonitor?.();
        } catch {}
        await resolveSessionRpc(session, '__agPrismHomeResolve', reqId, { ok: true, opened: true });
        return;
      }
      try {
        const epExpr = `(() => { try { return String(window[${JSON.stringify(WINDOW_BRIDGE_KEY)}]?.[${JSON.stringify(WINDOW_BRIDGE_ENDPOINT_KEY)}] || 'local'); } catch { return 'local'; } })()`;
        const epId = await evaluateOnSession(session, epExpr);
        const ctx = resolveEndpointContext(epId || 'local');
        if (!ctx.ok) {
          await resolveSessionRpc(session, '__agPrismHomeResolve', reqId, {
            ok: false,
            error: ctx.error,
            retryable: Boolean(ctx.retryable),
          });
          return;
        }
        if (input.action === 'warm-remote-cache') {
          if (ctx.endpoint?.isRemote) {
            const snap = await warmRemoteSidecarHomeSnapshot(ctx.endpoint, {
              force: Boolean(input.force),
            });
            await resolveSessionRpc(session, '__agPrismHomeResolve', reqId, {
              ok: Boolean(snap),
              warmed: Boolean(snap),
              scope: snap?.scope || 'remote',
            });
          } else {
            await resolveSessionRpc(session, '__agPrismHomeResolve', reqId, {
              ok: true,
              warmed: false,
              scope: 'local',
            });
          }
          return;
        }
        const snap = await buildPrismHomeSnapshot({
          range: input.range || 'all',
          workspace: input.workspace || 'all',
          includeArchived: input.includeArchived !== false,
          force: Boolean(input.force),
          quotaRefresh: Boolean(input.quotaRefresh),
          endpoint: ctx.endpoint,
        });
        await resolveSessionRpc(session, '__agPrismHomeResolve', reqId, snap);
      } catch (err) {
        await resolveSessionRpc(session, '__agPrismHomeResolve', reqId, {
          ok: false,
          error: String(err?.message || err),
        });
      }
      return;
    }

    if (name === '__agPrismOmniCall') {
      const reqId = msg.id;
      const action = String(msg.action || 'getServerInfo');
      try {
        await ensureOmniServer(true);
        if (!omniServer) {
          await resolveSessionRpc(session, '__agPrismOmniResolve', reqId, {
            ok: false,
            error: 'Omni server unavailable',
          });
          return;
        }
        const res = await omniServer.handleRpcAction(action, msg);
        await resolveSessionRpc(session, '__agPrismOmniResolve', reqId, res);
      } catch (err) {
        await resolveSessionRpc(session, '__agPrismOmniResolve', reqId, {
          ok: false,
          error: String(err?.message || err),
        });
      }
      return;
    }

    if (name === '__agPrismWallpaperCall') {
      const reqId = msg.id;
      const action = String(msg.action || 'status');
      const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
      try {
        const svc = await ensureWallpaperService(true);
        const res = await svc.handleAction(action, payload);
        if (typeof res?.config?.enabled === 'boolean') {
          const cur = loadSettings();
          if (cur.prismWallpaperEnabled !== res.config.enabled) {
            const next = persistNormalizedSettings({ ...cur, prismWallpaperEnabled: res.config.enabled });
            await broadcastSettingsUpdate(next);
          }
        }
        await resolveSessionRpc(session, '__agPrismWallpaperResolve', reqId, res);
      } catch (err) {
        await resolveSessionRpc(session, '__agPrismWallpaperResolve', reqId, {
          ok: false,
          error: String(err?.message || err),
        });
      }
    }
    } finally {
      recordBackendPerfSpan('prismCdp.bindingCall', performance.now() - perfT0);
    }
  }

  async function attachPageTarget(target) {
    const targetId = String(target?.targetId || target?.id || '');
    const wsUrl = String(target?.webSocketDebuggerUrl || '');
    if (!targetId || !wsUrl || pageSessions.has(targetId) || stopped) return;

    const session = {
      targetId,
      wsUrl,
      socket: null,
      mainFrameId: '',
      allowedMainContextIds: new Set(),
      defaultContextIdsByFrame: new Map(),
      settingsRequested: false,
      newDocScriptId: null,
      newDocCodeHash: null,
      injectChain: null,
      closed: false,
    };
    pageSessions.set(targetId, session);

    const promoteMainFrameContexts = (frameId) => {
      if (!frameId) return;
      session.allowedMainContextIds.clear();
      const recorded = session.defaultContextIdsByFrame.get(frameId);
      if (!recorded) return;
      for (const ctxId of recorded) {
        session.allowedMainContextIds.add(ctxId);
      }
    };

    const sock = new MinimalCdpSocket(wsUrl, {
      onEvent(method, params) {
        if (method === 'Page.frameNavigated' && !params?.frame?.parentId && params?.frame?.id) {
          session.mainFrameId = String(params.frame.id);
          promoteMainFrameContexts(session.mainFrameId);
        } else if (method === 'Runtime.executionContextCreated') {
          const ctx = params?.context;
          const aux = ctx?.auxData;
          if (ctx && Number.isInteger(ctx.id) && aux?.isDefault === true) {
            const frameId = typeof aux?.frameId === 'string' ? aux.frameId : '';
            if (frameId) {
              let set = session.defaultContextIdsByFrame.get(frameId);
              if (!set) {
                set = new Set();
                session.defaultContextIdsByFrame.set(frameId, set);
              }
              set.add(ctx.id);
            }
            if (session.mainFrameId ? frameId === session.mainFrameId : !frameId) {
              session.allowedMainContextIds.add(ctx.id);
            }
          }
        } else if (method === 'Runtime.executionContextDestroyed') {
          if (Number.isInteger(params?.executionContextId)) {
            const destroyedId = params.executionContextId;
            session.allowedMainContextIds.delete(destroyedId);
            for (const [fId, set] of session.defaultContextIdsByFrame.entries()) {
              set.delete(destroyedId);
              if (set.size === 0) session.defaultContextIdsByFrame.delete(fId);
            }
          }
        } else if (method === 'Runtime.executionContextsCleared') {
          session.allowedMainContextIds.clear();
          session.defaultContextIdsByFrame.clear();
        } else if (method === 'Runtime.bindingCalled') {
          void handleBindingCall(session, params);
        } else if (method === 'Page.domContentEventFired') {
          void injectAllChannelsIntoSession(session);
        }
      },
      onClose() {
        session.closed = true;
        pageSessions.delete(targetId);
      },
    });
    session.socket = sock;

    try {
      await sock.connect(2500);
      if (stopped) {
        sock.close();
        return;
      }
      await sock.send('Page.enable');
      const treeRes = await sock.send('Page.getFrameTree').catch(() => null);
      if (treeRes?.frameTree?.frame?.id) {
        session.mainFrameId = String(treeRes.frameTree.frame.id);
        promoteMainFrameContexts(session.mainFrameId);
      }
      await Promise.all([
        sock.send('Runtime.enable'),
        sock.send('Runtime.addBinding', { name: '__agPrismSetting' }).catch(() => {}),
        sock.send('Runtime.addBinding', { name: '__agPrismHomeCall' }).catch(() => {}),
        sock.send('Runtime.addBinding', { name: '__agPrismOmniCall' }).catch(() => {}),
        sock.send('Runtime.addBinding', { name: '__agPrismWallpaperCall' }).catch(() => {}),
        sock.send('Runtime.addBinding', { name: DRAFTS_RPC_BINDING }).catch(() => {}),
      ]);
      if (session.mainFrameId) {
        promoteMainFrameContexts(session.mainFrameId);
      }
      await injectAllChannelsIntoSession(session);
    } catch {
      session.closed = true;
      sock.close();
      pageSessions.delete(targetId);
    }
  }

  async function broadcastSettingsUpdate(nextSettings = null) {
    if (stopped) return;
    if (broadcastPromise) {
      broadcastQueued = true;
      return broadcastPromise;
    }
    broadcastPromise = (async () => {
      do {
        broadcastQueued = false;
        const runtimeCfg = getRuntimeConfig(nextSettings);
        const refreshExpr = buildRefreshConfigExpression(runtimeCfg);
        await Promise.allSettled(
          [...pageSessions.values()]
            .filter((session) => !session.closed)
            .map(async (session) => {
              await evaluateOnSession(session, refreshExpr);
              await syncLazyChannelsOnSession(session, runtimeCfg, { forceRemove: true });
            })
        );
        if (runtimeCfg.omniModule === 'off' && omniServer) {
          const srv = omniServer;
          omniServer = null;
          await srv.stop().catch(() => {});
        }
        if (!runtimeCfg.wallpaperEnabled && wallpaperService && !wallpaperService.isEnabledSync()) {
          const ws = wallpaperService;
          wallpaperService = null;
          await Promise.resolve(ws.dispose()).catch(() => {});
        }
        if (runtimeCfg.composerDrafts !== 'on' && runtimeCfg.composerDrafts !== true) {
          const storeToPurge =
            composerDraftsStore ||
            (fs.existsSync(resolveComposerDraftsStorePath()) ? new ComposerDraftsStore() : null);
          composerDraftsStore = null;
          if (storeToPurge) {
            await storeToPurge.disableAndPurgeAsync({ dispose: true }).catch(() => {});
          }
        }
      } while (broadcastQueued && !stopped);
    })();
    try {
      await broadcastPromise;
    } finally {
      broadcastPromise = null;
    }
  }

  async function scanAndAttachTargets() {
    if (stopped) return;
    const perfT0 = performance.now();
    try {
    const ports = findReadOnlyDevToolsPorts();
    if (ports.length === 0) return;
    const probeResults = await Promise.all(
      ports.map(async (port) => {
        const list = await fetchLocalJson(
          `http://127.0.0.1:${port}/json/list`,
          CDP_PORT_PROBE_TIMEOUT_MS
        );
        return { port, list };
      })
    );
    const matchedPorts = probeResults.filter((r) => Array.isArray(r.list) && r.list.length > 0);
    if (matchedPorts.length === 0 || stopped) return;

    const activePortSet = new Set(matchedPorts.map((r) => r.port));
    for (const [stalePort, staleSock] of browserSockets.entries()) {
      if (!activePortSet.has(stalePort) || !staleSock || staleSock.closed) {
        try { staleSock?.close?.(); } catch {}
        browserSockets.delete(stalePort);
      }
    }

    const tasks = [];

    for (const { port, list } of matchedPorts) {
      const existingSock = browserSockets.get(port);
      if (!existingSock || existingSock.closed) {
        tasks.push(
          (async () => {
            const ver = await fetchLocalJson(`http://127.0.0.1:${port}/json/version`, CDP_PORT_PROBE_TIMEOUT_MS);
            const bWs = ver?.webSocketDebuggerUrl;
            if (!bWs || stopped) return;
            const prevSock = browserSockets.get(port);
            if (prevSock && !prevSock.closed) return;
            const sock = new MinimalCdpSocket(bWs, {
              onEvent(method, params) {
                if (
                  method === 'Target.targetCreated' ||
                  method === 'Target.targetInfoChanged' ||
                  method === 'Target.targetDestroyed'
                ) {
                  try {
                    options.onTargetEvent?.(method, params);
                  } catch {}
                  if (method === 'Target.targetDestroyed' && params?.targetId) {
                    const dead = pageSessions.get(String(params.targetId));
                    if (dead) {
                      dead.closed = true;
                      dead.socket?.close?.();
                      pageSessions.delete(String(params.targetId));
                    }
                  } else if (isHostTargetCandidate(params?.targetInfo)) {
                    void scanAndAttachTargets();
                  }
                }
              },
              onClose() {
                if (browserSockets.get(port) === sock) {
                  browserSockets.delete(port);
                }
              },
            });
            try {
              await sock.connect(2000);
              await sock.send('Target.setDiscoverTargets', { discover: true });
              browserSockets.set(port, sock);
            } catch {
              sock.close();
            }
          })()
        );
      }

      for (const t of list) {
        if (isHostTargetCandidate(t)) {
          tasks.push(attachPageTarget(t));
        }
      }
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
    } finally {
      recordBackendPerfSpan('prismCdp.scanTargets', performance.now() - perfT0);
    }
  }

  function schedulePoll(ms = 5000) {
    if (stopped) return;
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(async () => {
      if (stopped) return;
      const ports = findReadOnlyDevToolsPorts();
      const needsScan =
        browserSockets.size === 0 ||
        ports.some((p) => {
          const s = browserSockets.get(p);
          return !s || s.closed;
        });
      if (needsScan) {
        await scanAndAttachTargets().catch(() => {});
      }
      schedulePoll(5000);
    }, ms);
    if (typeof rescanTimer.unref === 'function') rescanTimer.unref();
  }

  function start() {
    if (started || stopped) return;
    started = true;
    try {
      setPrismBridgeHooks({
        onSettingsChanged: (nextSettings) => {
          void broadcastSettingsUpdate(nextSettings);
        },
        onWallpaperAction: async (action, payload) => {
          const svc = await ensureWallpaperService(true);
          const res = await svc.handleAction(action, payload);
          if (typeof res?.config?.enabled === 'boolean') {
            const cur = loadSettings();
            if (cur.prismWallpaperEnabled !== res.config.enabled) {
              const updated = persistNormalizedSettings({ ...cur, prismWallpaperEnabled: res.config.enabled });
              await broadcastSettingsUpdate(updated);
            }
          }
          return res;
        },
        getOmniStatus: () => ({
          running: Boolean(omniServer?.running),
          ...(omniServer?.running ? omniServer.getServerInfo() : { port: 0, baseUrl: '' }),
        }),
      });
    } catch {
      // Optional hook binding
    }
    void scanAndAttachTargets().catch(() => {});
    schedulePoll(4500);
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(rescanTimer);
    rescanTimer = null;
    try {
      setPrismBridgeHooks({ onSettingsChanged: null, onWallpaperAction: null, getOmniStatus: null });
    } catch {}
    for (const sock of browserSockets.values()) {
      try { sock?.close?.(); } catch {}
    }
    browserSockets.clear();
    for (const s of pageSessions.values()) {
      s.closed = true;
      s.socket?.close?.();
    }
    pageSessions.clear();
    await stopLazyServices();
  }

  return {
    start,
    stop,
    scanAndAttachTargets,
    broadcastSettingsUpdate,
    getStatus: () => ({
      started,
      stopped,
      attachedPages: pageSessions.size,
      browserConnected: [...browserSockets.values()].some((s) => s && !s.closed),
      connectedPorts: [...browserSockets.keys()],
      omniRunning: Boolean(omniServer?.running),
      wallpaperRunning: Boolean(wallpaperService?.getConfigSync?.()?.serverRunning),
    }),
  };
}
