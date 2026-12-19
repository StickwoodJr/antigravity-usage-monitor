/**
 * @fileoverview 双栖模式（Window Overlay）本地回环桥接服务与 CDP 多窗口自动挂载调度器。
 *
 * 职责边界：
 * 1. 在 Sidecar 进程内维护仅绑定 `127.0.0.1` 随机端口的受保护 HTTP 桥接端点，
 *    通过一次性 256-bit 随机令牌 (`X-Usage-Monitor-Token`)、严格 `Origin` 校验与 Private Network CORS 头，
 *    为主窗口 Shadow DOM 内的悬浮面板提供与辅助栏完全一致的 `/api/*` 遥测与控制接口；
 * 2. 周期性探测本机 `Antigravity/DevToolsActivePort`，发现所有打开的主聊天窗口（支持多窗口并存），
 *    按需将最新的 `styles.css` 与 `app.js` 热挂载至窗口顶栏，并在用户关闭双栖开关时立即清理卸载；
 * 3. 完全不触碰宿主 `app.asar` 文件，客户端升级或无调试端口时静默回退至右侧辅助栏。
 */

import {
  existsSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  BRIDGE_API_PATHS,
  CONTEXT_WINDOWS_GLOBAL_KEY,
  LOCAL_ENDPOINT_ID,
  WINDOW_BRIDGE_ENDPOINT_HEADER,
  WINDOW_BRIDGE_ENDPOINT_KEY,
  WINDOW_BRIDGE_KEY,
  WINDOW_BRIDGE_ROUTE_KEY,
  WINDOW_OVERLAY_KEY,
  WINDOW_OVERLAY_METHODS,
} from '../shared/window-bridge-protocol.mjs';
import {
  DATA_DIR,
  computeRuntimeCodeVersion,
  loadJson,
  loadSettings,
  lsRuntimeEndpoint,
  normalizeWindowMountMode,
  saveJson,
} from './config.mjs';
import {
  createContextWindowSyncExpression,
  getContextWindowModels,
  resolveContextWindowRules,
} from './context-windows.mjs';
import {
  getRegisteredRemoteEndpoint,
  getRemoteEndpointSidecarWebviews,
  getRemoteEndpointTargetWsUrls,
  listRegisteredRemoteEndpoints,
  normalizeEndpointId,
  pruneStaleRemoteEndpoints,
  registerRemoteEndpoint,
  setRemoteSidecarHomeSnapshotInvoker,
  setRemoteWindowRpcInvoker,
} from './endpoint-registry.mjs';
import { getLocalHubPorts } from './ls-discovery.mjs';
import { callLsRpc, getContextModelCatalog } from './ls-rpc.mjs';
import { recordBackendPerfSpan } from './perf-telemetry-store.mjs';

const windowBridgeRef = `window[${JSON.stringify(WINDOW_BRIDGE_KEY)}]`;
const windowOverlayRef = `window[${JSON.stringify(WINDOW_OVERLAY_KEY)}]`;
const windowContextWindowsRef = `window[${JSON.stringify(CONTEXT_WINDOWS_GLOBAL_KEY)}]`;
const windowBridgeRouteKey = JSON.stringify(WINDOW_BRIDGE_ROUTE_KEY);
const windowBridgeEndpointKey = JSON.stringify(WINDOW_BRIDGE_ENDPOINT_KEY);
const overlayMethods = Object.fromEntries(
  Object.entries(WINDOW_OVERLAY_METHODS).map(([method, key]) => [method, JSON.stringify(key)])
);

const BRIDGE_MAX_BODY_BYTES = 64 * 1024;
const BRIDGE_MAX_EXPORT_BODY_BYTES = 8 * 1024 * 1024;
const ALLOWED_BRIDGE_PATHS = new Set(BRIDGE_API_PATHS);

/**
 * Detects a headless Linux SSH host where no desktop Antigravity Electron UI runs
 * (the top capsule is managed by the desktop app, so missing local CDP is expected).
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @param {string} [platform=process.platform]
 * @returns {boolean}
 */
export function detectHeadlessRemoteHost(env = process.env, platform = process.platform) {
  return (
    platform === 'linux' &&
    !env?.DISPLAY &&
    !env?.WAYLAND_DISPLAY &&
    Boolean(env?.SSH_CONNECTION || env?.SSH_CLIENT || env?.SSH_TTY)
  );
}

/**
 * 解析各操作系统下 Antigravity 2.0 与 Antigravity IDE 写入 `DevToolsActivePort` 的候选路径列表。
 * Linux 额外兼容全小写目录名、自定义 `XDG_CONFIG_HOME` 回退以及 Flatpak / Snap 一级容器配置目录。
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @param {string} [platform=process.platform]
 * @param {string} [homeDir=homedir()]
 * @param {{ readdirFn?: typeof readdirSync }|null} [fsOps=null]
 * @returns {string[]}
 */
export function resolveDevToolsPortCandidates(
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  fsOps = null
) {
  const explicitFile = String(env?.ANTIGRAVITY_DEVTOOLS_PORT_FILE || '').trim();
  if (explicitFile) {
    return [explicitFile];
  }
  const out = [];
  const seen = new Set();
  const pushUnique = (p) => {
    const clean = String(p || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };
  const portableRoot = String(env?.VSCODE_PORTABLE || '').trim();

  if (platform === 'win32') {
    const appData = env?.APPDATA || join(homeDir, 'AppData', 'Roaming');
    const localAppData = env?.LOCALAPPDATA || join(homeDir, 'AppData', 'Local');
    pushUnique(join(appData, 'Antigravity', 'DevToolsActivePort'));
    pushUnique(join(localAppData, 'Antigravity', 'DevToolsActivePort'));
    pushUnique(join(appData, 'Antigravity IDE', 'DevToolsActivePort'));
    pushUnique(join(localAppData, 'Antigravity IDE', 'DevToolsActivePort'));
    if (portableRoot) {
      pushUnique(join(portableRoot, 'user-data', 'DevToolsActivePort'));
    }
    return out;
  }
  if (platform === 'darwin') {
    pushUnique(join(homeDir, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'));
    pushUnique(
      join(homeDir, 'Library', 'Application Support', 'Antigravity IDE', 'DevToolsActivePort')
    );
    pushUnique(join(homeDir, 'Library', 'Application Support', 'antigravity', 'DevToolsActivePort'));
    pushUnique(
      join(homeDir, 'Library', 'Application Support', 'antigravity-ide', 'DevToolsActivePort')
    );
    pushUnique(join(homeDir, '.config', 'Antigravity', 'DevToolsActivePort'));
    pushUnique(join(homeDir, '.config', 'Antigravity IDE', 'DevToolsActivePort'));
    if (portableRoot) {
      pushUnique(join(portableRoot, 'user-data', 'DevToolsActivePort'));
    }
    return out;
  }

  const defaultConfigHome = join(homeDir, '.config');
  const configHome = env?.XDG_CONFIG_HOME || defaultConfigHome;
  pushUnique(join(configHome, 'Antigravity', 'DevToolsActivePort'));
  pushUnique(join(configHome, 'Antigravity IDE', 'DevToolsActivePort'));
  pushUnique(join(configHome, 'antigravity', 'DevToolsActivePort'));
  pushUnique(join(configHome, 'antigravity-ide', 'DevToolsActivePort'));
  if (configHome !== defaultConfigHome) {
    pushUnique(join(defaultConfigHome, 'Antigravity', 'DevToolsActivePort'));
    pushUnique(join(defaultConfigHome, 'Antigravity IDE', 'DevToolsActivePort'));
    pushUnique(join(defaultConfigHome, 'antigravity', 'DevToolsActivePort'));
    pushUnique(join(defaultConfigHome, 'antigravity-ide', 'DevToolsActivePort'));
  }
  if (portableRoot) {
    pushUnique(join(portableRoot, 'user-data', 'DevToolsActivePort'));
  }

  const readdirFn = fsOps?.readdirFn || readdirSync;
  const flatpakRoot = join(homeDir, '.var', 'app');
  try {
    for (const rawEntry of readdirFn(flatpakRoot) || []) {
      const appId = typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.name || '');
      if (!appId || !/antigravity/i.test(appId)) continue;
      pushUnique(join(flatpakRoot, appId, 'config', 'Antigravity', 'DevToolsActivePort'));
      pushUnique(join(flatpakRoot, appId, 'config', 'antigravity', 'DevToolsActivePort'));
      pushUnique(join(flatpakRoot, appId, 'config', 'Antigravity IDE', 'DevToolsActivePort'));
    }
  } catch {
    // 宿主机未安装 Flatpak 或目录不可读时静默忽略
  }

  const snapRoot = join(homeDir, 'snap');
  try {
    for (const rawEntry of readdirFn(snapRoot) || []) {
      const snapName = typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.name || '');
      if (!snapName || !/antigravity/i.test(snapName)) continue;
      pushUnique(join(snapRoot, snapName, 'current', '.config', 'Antigravity', 'DevToolsActivePort'));
      pushUnique(join(snapRoot, snapName, 'current', '.config', 'antigravity', 'DevToolsActivePort'));
      pushUnique(
        join(snapRoot, snapName, 'current', '.config', 'Antigravity IDE', 'DevToolsActivePort')
      );
    }
  } catch {
    // 宿主机未安装 Snap 或目录不可读时静默忽略
  }

  return out;
}

/**
 * 解析 Antigravity IDE 启动参数文件 `argv.json` 路径（兼容便携模式 `VSCODE_PORTABLE`）。
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @param {string} [homeDir=homedir()]
 * @returns {string}
 */
export function resolveIdeArgvPath(env = process.env, homeDir = homedir()) {
  const portableRoot = String(env?.VSCODE_PORTABLE || '').trim();
  if (portableRoot) {
    return join(portableRoot, 'argv.json');
  }
  return join(homeDir, '.antigravity-ide', 'argv.json');
}

/**
 * 词法扫描 JSONC 文本（支持 `//`、`/* ... * /` 注释与尾随逗号），提取纯 JSON 字符串及顶层键值坐标。
 *
 * @param {string} rawText
 */
function scanJsoncObject(rawText) {
  const text = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
  const offsetDelta = rawText.length - text.length;
  const tokens = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < len && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const closeIdx = text.indexOf('*/', i + 2);
      if (closeIdx < 0) return null;
      i = closeIdx + 2;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < len) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      const rawToken = text.slice(start, i);
      let strVal = null;
      try {
        strVal = JSON.parse(rawToken);
      } catch {
        return null;
      }
      tokens.push({
        type: 'string',
        value: strVal,
        raw: rawToken,
        start: start + offsetDelta,
        end: i + offsetDelta,
      });
      continue;
    }
    if ('{}[]:,'.includes(ch)) {
      tokens.push({
        type: 'punct',
        raw: ch,
        start: i + offsetDelta,
        end: i + 1 + offsetDelta,
      });
      i += 1;
      continue;
    }
    const start = i;
    while (
      i < len &&
      !' \t\r\n{}[]:,"'.includes(text[i]) &&
      !(text[i] === '/' && (text[i + 1] === '/' || text[i + 1] === '*'))
    ) {
      i += 1;
    }
    tokens.push({
      type: 'primitive',
      raw: text.slice(start, i),
      start: start + offsetDelta,
      end: i + offsetDelta,
    });
  }

  if (tokens.length < 2 || tokens[0].raw !== '{' || tokens[tokens.length - 1].raw !== '}') {
    return null;
  }

  const cleanParts = [];
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    const nextTok = tokens[idx + 1];
    if (tok.raw === ',' && nextTok && (nextTok.raw === '}' || nextTok.raw === ']')) {
      continue;
    }
    cleanParts.push(tok.raw);
  }

  let parsed = null;
  try {
    parsed = JSON.parse(cleanParts.join(''));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const topProps = new Map();
  let depth = 0;
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    if (tok.raw === '{' || tok.raw === '[') {
      depth += 1;
      continue;
    }
    if (tok.raw === '}' || tok.raw === ']') {
      depth -= 1;
      continue;
    }
    if (depth === 1 && tok.type === 'string' && tokens[idx + 1]?.raw === ':') {
      const valFirst = tokens[idx + 2];
      if (!valFirst) break;
      let valLastIdx = idx + 2;
      if (valFirst.raw === '{' || valFirst.raw === '[') {
        let subDepth = 1;
        valLastIdx += 1;
        while (valLastIdx < tokens.length && subDepth > 0) {
          if (tokens[valLastIdx].raw === '{' || tokens[valLastIdx].raw === '[') subDepth += 1;
          else if (tokens[valLastIdx].raw === '}' || tokens[valLastIdx].raw === ']') subDepth -= 1;
          if (subDepth > 0) valLastIdx += 1;
        }
      }
      const valLast = tokens[valLastIdx] || valFirst;
      topProps.set(tok.value, {
        keyStart: tok.start,
        valStart: valFirst.start,
        valEnd: valLast.end,
      });
      idx = valLastIdx;
    }
  }

  const closeTok = tokens[tokens.length - 1];
  const prevTok = tokens[tokens.length - 2];
  return {
    parsed,
    topProps,
    closeBraceIdx: closeTok.start,
    lastSigEndIdx: prevTok.end,
    lastSigRaw: prevTok.raw,
  };
}

/**
 * 在保留全部 JSONC 注释、缩进与既有键的前提下，确保 `argv.json` 包含字符串类型的
 * `"remote-debugging-port"`（Antigravity IDE 主进程仅接受非空字符串值，数值 `0` 会被忽略）。
 *
 * @param {string} rawText
 * @returns {{ changed: boolean, valid: boolean, alreadyConfigured?: boolean, portValue?: string, reason?: string, text: string }}
 */
export function ensureRemoteDebuggingInArgvText(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    // 新建文件使用纯 JSON（无注释），同时兼容 VS Code/IDE JSONC 解析器与 Electron 严格 JSON.parse()
    const fresh = '{\n\t"remote-debugging-port": "0"\n}\n';
    return { changed: true, valid: true, portValue: '0', text: fresh };
  }

  const scanned = scanJsoncObject(rawText);
  if (!scanned) {
    return { changed: false, valid: false, reason: 'invalid_jsonc', text: rawText };
  }

  const existingVal = scanned.parsed['remote-debugging-port'];
  if (typeof existingVal === 'string' && existingVal.trim().length > 0) {
    return {
      changed: false,
      valid: true,
      alreadyConfigured: true,
      portValue: existingVal.trim(),
      text: rawText,
    };
  }

  const desiredPortStr =
    typeof existingVal === 'number' &&
    Number.isInteger(existingVal) &&
    existingVal >= 0 &&
    existingVal <= 65535
      ? String(existingVal)
      : '0';

  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const indentMatch = rawText.match(/^[ \t]+(?=")/m);
  const indent = indentMatch ? indentMatch[0] : '\t';

  let nextText = '';
  const propSpan = scanned.topProps.get('remote-debugging-port');
  if (propSpan) {
    nextText =
      rawText.slice(0, propSpan.valStart) +
      JSON.stringify(desiredPortStr) +
      rawText.slice(propSpan.valEnd);
  } else {
    let working = rawText;
    let closeIdx = scanned.closeBraceIdx;
    if (scanned.lastSigRaw !== '{' && scanned.lastSigRaw !== ',') {
      working =
        working.slice(0, scanned.lastSigEndIdx) + ',' + working.slice(scanned.lastSigEndIdx);
      closeIdx += 1;
    }
    let insertPos = closeIdx;
    while (insertPos > 0 && (working[insertPos - 1] === ' ' || working[insertPos - 1] === '\t')) {
      insertPos -= 1;
    }
    const hasNewlineBeforeClose =
      insertPos > 0 && (working[insertPos - 1] === '\n' || working[insertPos - 1] === '\r');
    const insertion = hasNewlineBeforeClose
      ? `${indent}"remote-debugging-port": ${JSON.stringify(desiredPortStr)}${eol}`
      : `${eol}${indent}"remote-debugging-port": ${JSON.stringify(desiredPortStr)}${eol}`;
    nextText = working.slice(0, insertPos) + insertion + working.slice(insertPos);
  }

  const verifyScan = scanJsoncObject(nextText);
  if (!verifyScan || verifyScan.parsed['remote-debugging-port'] !== desiredPortStr) {
    return { changed: false, valid: false, reason: 'post_check_failed', text: rawText };
  }

  return {
    changed: true,
    valid: true,
    portValue: desiredPortStr,
    text: nextText,
  };
}

/**
 * Disabled in hardened fork: modifying `~/.antigravity-ide/argv.json` is prohibited.
 *
 * @returns {{ changed: false, updated: false, checked: false, disabled: true, reason: 'disabled_in_hardened_fork' }}
 */
export function ensureIdeRemoteDebuggingArgv() {
  return {
    changed: false,
    updated: false,
    checked: false,
    disabled: true,
    reason: 'disabled_in_hardened_fork',
  };
}

/**
 * 从 `DevToolsActivePort` 文件文本首行提取合法的本地调试端口号。
 *
 * @param {string} rawText
 * @returns {number|null}
 */
export function parseDevToolsPortFile(rawText) {
  if (typeof rawText !== 'string' || !rawText) return null;
  const firstLine = rawText.split(/\r?\n/)[0]?.trim() || '';
  if (!/^\d+$/.test(firstLine)) return null;
  const port = Number(firstLine);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

const IDE_WORKBENCH_URL_RE =
  /^vscode-file:\/\/vscode-app\/.+\/workbench(?:\.esm|-jetski-agent)?\.html(?:[?#]|$)/i;
const LOOPBACK_APP_URL_RE =
  /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+(?:\/|$)/i;
const EXCLUDED_LOOPBACK_PAGE_PATH_RE =
  /^\/(?:viewer|sandbox|stream|api|launchpad(?:\.html)?)(?:\/|$)/i;
const EXCLUDED_LOOPBACK_PAGE_TITLE_RE =
  /^(?:untitled|launchpad|usage(?:\s*&\s*speed)?\s*monitor)$/i;

/**
 * 判断 CDP `/json/list` 返回的目标是否为 Antigravity 2.0 (HTTPS / 2.41.1+ HTTP) 或 Antigravity IDE 主窗口页面，
 * 严格排除 `vscode-webview://` 子视图、`sharedProcess.html`、扩展聊天视图、侧栏/独立监控页、OmniServer 预览页、
 * DevTools 面板与非本机回环地址。
 *
 * @param {object} target
 * @returns {boolean}
 */
export function isAntigravityMainPageTarget(target) {
  if (!target || typeof target !== 'object') return false;
  if (target.type !== 'page') return false;
  const url = String(target.url || '').trim();
  const wsUrl = String(target.webSocketDebuggerUrl || '').trim();
  if (!/^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//i.test(wsUrl)) {
    return false;
  }
  if (IDE_WORKBENCH_URL_RE.test(url)) {
    return true;
  }
  if (!LOOPBACK_APP_URL_RE.test(url)) {
    return false;
  }
  if (/[?&]extension(?:View|Variant)=/i.test(url)) {
    return false;
  }
  const title = String(target.title || '').trim();
  if (EXCLUDED_LOOPBACK_PAGE_TITLE_RE.test(title)) {
    return false;
  }
  try {
    const parsed = new URL(url);
    if (EXCLUDED_LOOPBACK_PAGE_PATH_RE.test(parsed.pathname || '/')) {
      return false;
    }
    if (parsed.protocol === 'http:' && parsed.searchParams.has('conversationId')) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * 从 Antigravity IDE 内嵌扩展聊天 iframe 地址（如 `http://127.0.0.1:41362/c/<uuid>?extensionView=true`）
 * 中提取当前正在查看的会话 UUID。
 *
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function extractIdeExtensionCascadeId(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url) return '';
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//i.test(url)) {
    return '';
  }
  if (!/[?&]extension(?:View|Variant)=/i.test(url)) {
    return '';
  }
  const m = url.match(
    /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i
  );
  return m ? m[1] : '';
}

/**
 * 判断 CDP 目标是否为 Antigravity IDE 内嵌扩展聊天视图（OOPIF `iframe`），
 * 严格限定本机回环地址并校验 `extensionView`/`extensionVariant` 参数、`/c/<uuid>` 路由或已发现的 LS Hub 端口。
 *
 * @param {object} target
 * @param {string} [lsAddr='']
 * @returns {boolean}
 */
export function isIdeExtensionChatTarget(target, lsAddr = '') {
  if (!target || typeof target !== 'object') return false;
  if (isAntigravityMainPageTarget(target)) return false;
  const type = String(target.type || '').trim().toLowerCase();
  if (type !== 'iframe' && type !== 'webview' && type !== 'page') return false;
  const url = String(target.url || '').trim();
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+(?:\/|$)/i.test(url)) {
    return false;
  }
  if (/[?&]extension(?:View|Variant)=/i.test(url)) {
    return true;
  }
  if (
    /\/c\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:[/?#]|$)/i.test(url)
  ) {
    return true;
  }
  const cleanLsAddr = String(lsAddr || '').trim().toLowerCase();
  if (cleanLsAddr) {
    try {
      const parsed = new URL(url);
      if (parsed.host.toLowerCase() === cleanLsAddr) {
        return true;
      }
    } catch {
      // 忽略非法 URL
    }
  }
  return false;
}

/**
 * 将同一调试端口下的扩展聊天子 iframe 会话路由与可注入聊天目标（按 `parentId` 树隔离，单窗口缺省时安全兜底）
 * 关联到对应的 Antigravity IDE `workbench.html` 主窗口目标上。
 *
 * @param {Array<object>} rawTargets
 * @param {Array<object>} mainTargets
 * @param {{ lsAddr?: string, cdpPort?: number }} [options]
 * @returns {Array<object>}
 */
export function associateIdeIframeRoutes(rawTargets, mainTargets, options = undefined) {
  if (!Array.isArray(mainTargets) || mainTargets.length === 0) return [];
  const lsAddr = String(options?.lsAddr || '').trim();
  const cdpPort = Number(options?.cdpPort || 0);
  const allList = Array.isArray(rawTargets) ? rawTargets : mainTargets;
  const byId = new Map();
  for (const t of allList) {
    if (t && typeof t === 'object' && t.id) {
      byId.set(String(t.id), t);
    }
  }

  const ideTargets = mainTargets.filter((t) =>
    IDE_WORKBENCH_URL_RE.test(String(t?.url || '').trim())
  );
  const mainIdeIds = new Set(ideTargets.map((t) => String(t?.id || '')).filter(Boolean));
  const routeByMainId = new Map();
  const unanchoredRoutes = [];
  const chatTargetsByMainId = new Map();
  const unanchoredChatTargets = [];

  for (const t of allList) {
    if (!t || typeof t !== 'object') continue;
    if (t.type !== 'iframe' && isAntigravityMainPageTarget(t)) continue;

    const isChatFrame = isIdeExtensionChatTarget(t, lsAddr);
    const cascadeId = extractIdeExtensionCascadeId(t.url);
    if (!cascadeId && !isChatFrame) continue;

    let matchedMainId = '';
    let curId = String(t.parentId || '').trim();
    const visited = new Set();
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      if (mainIdeIds.has(curId)) {
        matchedMainId = curId;
        break;
      }
      const parentTarget = byId.get(curId);
      curId = parentTarget ? String(parentTarget.parentId || '').trim() : '';
    }

    if (cascadeId) {
      if (matchedMainId) {
        if (!routeByMainId.has(matchedMainId)) {
          routeByMainId.set(matchedMainId, cascadeId);
        }
      } else {
        unanchoredRoutes.push(cascadeId);
      }
    }

    if (isChatFrame) {
      const rawUrl = String(t.url || '').trim();
      const rawWs = String(t.webSocketDebuggerUrl || '').trim();
      let wsUrl = '';
      if (/^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//i.test(rawWs)) {
        wsUrl = rawWs;
      } else if (cdpPort > 0 && t.id) {
        wsUrl = `ws://127.0.0.1:${cdpPort}/devtools/page/${encodeURIComponent(String(t.id))}`;
      }
      let origin = '';
      try {
        origin = new URL(rawUrl).origin;
      } catch {
        // 忽略非法 URL
      }
      const fallbackUuidMatch = rawUrl.match(
        /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i
      );
      const chatEntry = {
        id: String(t.id || ''),
        url: rawUrl,
        origin,
        cascadeId: cascadeId || (fallbackUuidMatch ? fallbackUuidMatch[1] : ''),
        webSocketDebuggerUrl: wsUrl,
        isIdeChatFrame: true,
      };
      if (matchedMainId) {
        if (!chatTargetsByMainId.has(matchedMainId)) {
          chatTargetsByMainId.set(matchedMainId, []);
        }
        chatTargetsByMainId.get(matchedMainId).push(chatEntry);
      } else {
        unanchoredChatTargets.push(chatEntry);
      }
    }
  }

  return mainTargets.map((t) => {
    const isIde = IDE_WORKBENCH_URL_RE.test(String(t?.url || '').trim());
    if (!isIde) {
      return {
        ...t,
        isIdeWorkbench: false,
        ideRouteCascadeId: '',
        ideChatTargets: [],
      };
    }
    const tid = String(t?.id || '');
    let routeId = (tid && routeByMainId.get(tid)) || '';
    if (!routeId && ideTargets.length === 1 && unanchoredRoutes.length > 0) {
      routeId = unanchoredRoutes[0];
    }
    let chatTargets = tid && chatTargetsByMainId.has(tid) ? [...chatTargetsByMainId.get(tid)] : [];
    if (chatTargets.length === 0 && ideTargets.length === 1 && unanchoredChatTargets.length > 0) {
      chatTargets = [...unanchoredChatTargets];
    }
    return {
      ...t,
      isIdeWorkbench: true,
      ideRouteCascadeId: routeId,
      ideChatTargets: chatTargets,
    };
  });
}

/**
 * 判断 CDP 目标是否为 Usage Monitor 侧栏 Webview，供远端主机 Home Studio 快照直连复用。
 *
 * @param {object} target
 * @returns {boolean}
 */
export function isSidecarWebviewTarget(target) {
  if (!target || typeof target !== 'object') return false;
  if (isAntigravityMainPageTarget(target)) return false;
  const type = String(target.type || '').trim().toLowerCase();
  if (type !== 'webview' && type !== 'iframe' && type !== 'page') return false;
  const wsUrl = String(target.webSocketDebuggerUrl || '').trim();
  const tid = String(target.id || '').trim();
  if (!wsUrl && !tid) return false;
  const title = String(target.title || '').trim();
  if (/usage[-_\s]?monitor/i.test(title)) {
    return true;
  }
  const url = String(target.url || '').trim();
  if (
    /usage[-_\s]?monitor/i.test(url) &&
    /^(?:plugin:\/\/|sidecar:\/\/|vscode-webview:\/\/|https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+|chrome-extension:\/\/|file:\/\/)/i.test(
      url
    )
  ) {
    return true;
  }
  return false;
}

/**
 * 将同一 CDP 调试端口下的 Usage Monitor 侧栏 Webview 目标按 `parentId` 树锚定到对应的主窗口，
 * 未能命中 `parentId` 链的候选则作为 `anchored: false` 兜底候选附加在主窗口后。
 *
 * @param {Array<object>} rawTargets
 * @param {Array<object>} mainTargets
 * @param {{ cdpPort?: number }} [options]
 * @returns {Array<object>}
 */
export function associateSidecarWebviewTargets(rawTargets, mainTargets, options = undefined) {
  if (!Array.isArray(mainTargets) || mainTargets.length === 0) return [];
  const cdpPort = Number(options?.cdpPort || 0);
  const allList = Array.isArray(rawTargets) ? rawTargets : mainTargets;
  const byId = new Map();
  for (const t of allList) {
    if (t && typeof t === 'object' && t.id) {
      byId.set(String(t.id), t);
    }
  }

  const mainIds = new Set(mainTargets.map((t) => String(t?.id || '')).filter(Boolean));
  const anchoredByMainId = new Map();
  const unanchored = [];

  for (const t of allList) {
    if (!isSidecarWebviewTarget(t)) continue;
    let matchedMainId = '';
    let curId = String(t.parentId || '').trim();
    const visited = new Set();
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      if (mainIds.has(curId)) {
        matchedMainId = curId;
        break;
      }
      const parentTarget = byId.get(curId);
      curId = parentTarget ? String(parentTarget.parentId || '').trim() : '';
    }

    const rawWsUrl = String(t.webSocketDebuggerUrl || '').trim();
    const tid = String(t.id || '').trim();
    const fallbackWsUrl =
      !rawWsUrl && cdpPort > 0 && tid
        ? `ws://127.0.0.1:${cdpPort}/devtools/page/${encodeURIComponent(tid)}`
        : rawWsUrl;

    const candidate = {
      id: tid,
      wsUrl: fallbackWsUrl,
      title: String(t.title || ''),
      url: String(t.url || ''),
      parentId: String(t.parentId || ''),
      cdpPort,
      anchored: Boolean(matchedMainId),
    };

    if (matchedMainId) {
      if (!anchoredByMainId.has(matchedMainId)) {
        anchoredByMainId.set(matchedMainId, []);
      }
      anchoredByMainId.get(matchedMainId).push(candidate);
    } else {
      unanchored.push(candidate);
    }
  }

  return mainTargets.map((mainTarget) => {
    const tid = String(mainTarget?.id || '');
    const anchoredList = tid && anchoredByMainId.has(tid) ? anchoredByMainId.get(tid) : [];
    const seenWs = new Set();
    const merged = [];
    for (const item of [...anchoredList, ...unanchored]) {
      if (!item?.wsUrl || seenWs.has(item.wsUrl)) continue;
      seenWs.add(item.wsUrl);
      merged.push(item);
    }
    return {
      ...mainTarget,
      sidecarWebviewTargets: merged,
    };
  });
}

/**
 * 构造在 Usage Monitor 侧栏 Webview 内通过 `window.sidecar.fetch('/api/prism/home-snapshot?...')`
 * 直接拉取所在主机预计算 Home Studio 快照的 CDP 执行脚本。
 *
 * @param {{
 *   range?: string,
 *   workspace?: string,
 *   includeArchived?: boolean,
 *   force?: boolean,
 *   conversationId?: string,
 *   timeoutMs?: number,
 * }} [params]
 * @returns {string}
 */
export function buildWindowSidecarHomeSnapshotExpression(params = {}) {
  const range = ['all', '30d', '7d'].includes(String(params?.range || ''))
    ? String(params.range)
    : 'all';
  const workspace =
    typeof params?.workspace === 'string' && params.workspace ? params.workspace : 'all';
  const includeArchived = params?.includeArchived === false ? 'false' : 'true';
  const force = params?.force ? '1' : '0';
  const conversationId = String(params?.conversationId || '').trim();

  const qsParams = new URLSearchParams({
    range,
    workspace,
    includeArchived,
    force,
  });
  if (conversationId) {
    qsParams.set('conversationId', conversationId);
  }
  const requestPath = `/api/prism/home-snapshot?${qsParams.toString().replace(/\+/g, '%20')}`;
  const safeTimeout = Math.max(1000, Math.min(20000, Number(params?.timeoutMs) || 5000));

  return `(async () => {
    try {
      if (
        typeof window === 'undefined' ||
        typeof window.sidecar?.fetch !== 'function' ||
        typeof document === 'undefined' ||
        !document.getElementById('app-root')
      ) {
        return { ok: false, notSidecar: true };
      }
      let timer = 0;
      try {
        const fetchPromise = window.sidecar.fetch(${JSON.stringify(requestPath)}, {
          method: 'GET',
          headers: { 'Content-Type': 'application/json' },
        });
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Sidecar home-snapshot timeout')), ${safeTimeout});
        });
        const res = await Promise.race([fetchPromise, timeoutPromise]);
        let data = null;
        let status = 200;
        let resOk = true;
        if (res && typeof res.json === 'function') {
          status = Number(res.status || 200);
          resOk = res.ok !== false && status >= 200 && status < 300;
          data = await res.json().catch(() => null);
        } else if (res && typeof res === 'object' && 'body' in res) {
          status = Number(res.status || 200);
          resOk = res.ok !== false && status >= 200 && status < 300;
          data = typeof res.body === 'string' ? JSON.parse(res.body) : res.body;
        } else {
          data = res;
        }
        if (!resOk) {
          return { ok: false, status, error: data?.error || ('HTTP ' + status) };
        }
        if (data && data.ok === true && data.rollup && typeof data.rollup === 'object') {
          return { ok: true, data };
        }
        return { ok: false, status, error: data?.error || 'Invalid home snapshot payload' };
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (err) {
      return { ok: false, status: 0, error: String(err?.message || err || 'Sidecar fetch error') };
    }
  })()`;
}

/**
 * 构造在 Antigravity 主窗口上下文中通过 `postMessage` 向同窗内嵌 Sidecar iframe
 * (`iframe[data-testid="sidecar-iframe"]` 等) 请求 `/api/prism/home-snapshot` 的执行脚本。
 *
 * @param {{
 *   range?: string,
 *   workspace?: string,
 *   includeArchived?: boolean,
 *   force?: boolean,
 *   conversationId?: string,
 *   timeoutMs?: number,
 * }} [params]
 * @returns {string}
 */
export function buildWindowPostMessageSidecarHomeSnapshotExpression(params = {}) {
  const range = ['all', '30d', '7d'].includes(String(params?.range || ''))
    ? String(params.range)
    : 'all';
  const workspace =
    typeof params?.workspace === 'string' && params.workspace ? params.workspace : 'all';
  const includeArchived = params?.includeArchived !== false;
  const force = Boolean(params?.force);
  const conversationId = String(params?.conversationId || '').trim();
  const safeTimeout = Math.max(1000, Math.min(20000, Number(params?.timeoutMs) || 12000));
  const payloadParams = {
    range,
    workspace,
    includeArchived,
    force,
    conversationId,
    timeoutMs: safeTimeout,
  };

  return `(() => {
    try {
      if (typeof window === 'undefined' || typeof document === 'undefined') {
        return Promise.resolve({ ok: false, noFrames: true });
      }
      const selectors = [
        'iframe[data-testid="sidecar-iframe"]',
        '[data-testid="sidecar-iframe-slot"] iframe',
        '[data-testid="aux-pane-split"] iframe',
        'iframe[src*="usage-monitor"]',
        'iframe[src^="plugin://"]',
        'iframe[src^="vscode-webview://"]',
      ];
      const frames = [];
      const seen = new Set();
      for (const sel of selectors) {
        const list = document.querySelectorAll ? document.querySelectorAll(sel) : [];
        for (const el of list) {
          if (!el || seen.has(el) || !el.contentWindow) continue;
          seen.add(el);
          frames.push(el);
        }
      }
      if (frames.length === 0) {
        return Promise.resolve({ ok: false, noFrames: true });
      }
      const matchedSources = new Set(frames.map((el) => el.contentWindow).filter(Boolean));
      const requestId = 'ag_hs_' + Date.now() + '_' + Math.random().toString(36).slice(2, 9);
      return new Promise((resolve) => {
        let settled = false;
        let acked = false;
        let ackTimer = 0;
        let totalTimer = 0;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          if (ackTimer) clearTimeout(ackTimer);
          if (totalTimer) clearTimeout(totalTimer);
          try { window.removeEventListener('message', onMsg); } catch {}
          resolve(result);
        };
        const onMsg = (ev) => {
          if (!ev || !matchedSources.has(ev.source)) return;
          const d = ev.data;
          if (!d || typeof d !== 'object' || String(d.requestId || '') !== requestId) return;
          if (d.type === 'ag-usage-monitor:home-snapshot-ack') {
            acked = true;
            if (ackTimer) {
              clearTimeout(ackTimer);
              ackTimer = 0;
            }
            return;
          }
          if (d.type === 'ag-usage-monitor:home-snapshot-res') {
            if (d.ok && d.data && d.data.ok === true && d.data.rollup && typeof d.data.rollup === 'object') {
              finish({ ok: true, data: d.data });
            } else {
              finish({ ok: false, error: String(d.error || 'Sidecar home-snapshot failed') });
            }
          }
        };
        window.addEventListener('message', onMsg);
        ackTimer = setTimeout(() => {
          if (!acked) finish({ ok: false, noAck: true });
        }, 1800);
        totalTimer = setTimeout(() => {
          finish({ ok: false, timeout: true });
        }, ${safeTimeout});
        const reqMsg = {
          type: 'ag-usage-monitor:home-snapshot-req',
          requestId,
          params: ${JSON.stringify(payloadParams)},
        };
        for (const el of frames) {
          try {
            el.contentWindow.postMessage(reqMsg, '*');
          } catch {}
        }
      });
    } catch (err) {
      return Promise.resolve({ ok: false, error: String(err?.message || err || 'postMessage error') });
    }
  })()`;
}

function endpointMatchesRemoteHostname(endpoint, remoteHost) {
  if (!remoteHost) return false;
  const candidates = [endpoint?.stableHostKey, endpoint?.label]
    .map((v) => String(v || '').trim().toLowerCase())
    .filter(Boolean);
  if (candidates.length === 0) return false;
  const hostShort = remoteHost.split('.')[0];
  for (const rawCand of candidates) {
    let cleaned = rawCand.replace(/^ssh:\/\//, '').replace(/:\d+$/, '');
    const atIdx = cleaned.lastIndexOf('@');
    if (atIdx >= 0) cleaned = cleaned.slice(atIdx + 1);
    const cleanedShort = cleaned.split('.')[0];
    if (
      cleaned === remoteHost ||
      rawCand.includes(remoteHost) ||
      remoteHost.includes(cleaned) ||
      (hostShort && cleanedShort && hostShort === cleanedShort)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 对未通过 `parentId` 树锚定的 Sidecar Webview 兜底快照执行严格主机隔离校验，
 * 防止把本机桌面 Sidecar 或另一台远端主机的数据串入当前远端端点。
 *
 * @param {object|null|undefined} data
 * @param {object|null|undefined} endpoint
 * @param {string} [localHostname='']
 * @param {number} [registeredRemoteCount=1]
 * @returns {boolean}
 */
export function shouldAcceptUnanchoredSidecarSnapshot(
  data,
  endpoint,
  localHostname = '',
  registeredRemoteCount = 1
) {
  const meta = data?.hostMeta;
  if (!meta || typeof meta !== 'object') return false;
  const remoteHost = String(meta.hostname || '').trim().toLowerCase();
  const localHost = String(localHostname || '').trim().toLowerCase();
  const isHeadless = Boolean(meta.isHeadlessRemote);

  if (!isHeadless && localHost && remoteHost && remoteHost === localHost) {
    return false;
  }
  if (!remoteHost && !isHeadless) {
    return false;
  }
  if (Number(registeredRemoteCount || 0) > 1) {
    return endpointMatchesRemoteHostname(endpoint, remoteHost);
  }
  return true;
}

/**
 * 构建从 SSH 主窗口直接通过 Antigravity `plugin://` 协议访问远端 Usage Monitor Sidecar
 * `/api/prism/home-snapshot` 的表达式：即使启动时右侧 Usage Monitor 边栏尚未打开（无 iframe），
 * 也可通过同源 `GetSidecars` 发现远端 sidecar 端口与 token 并直接拉取完整远端主页快照。
 *
 * @param {{ range?: string, workspace?: string, includeArchived?: boolean, force?: boolean, conversationId?: string, timeoutMs?: number }} [params]
 * @returns {string}
 */
export function buildWindowDirectPluginSidecarHomeSnapshotExpression(params = {}) {
  const range = ['all', '30d', '7d'].includes(String(params?.range || ''))
    ? String(params.range)
    : 'all';
  const workspace = String(params?.workspace || 'all');
  const includeArchived = params?.includeArchived !== false;
  const force = Boolean(params?.force);
  const conversationId = String(params?.conversationId || '');
  const safeTimeout = Math.max(1000, Math.min(20000, Number(params?.timeoutMs) || 10000));

  const qs = new URLSearchParams();
  qs.set('range', range);
  qs.set('workspace', workspace || 'all');
  qs.set('includeArchived', includeArchived ? '1' : '0');
  if (force) qs.set('force', '1');
  if (conversationId) qs.set('conversationId', conversationId);
  const queryBase = qs.toString();

  return `(async () => {
    try {
      if (typeof window === 'undefined' || typeof fetch !== 'function') {
        return { ok: false, error: 'fetch unavailable' };
      }
      const cfg = window.__APP_CONFIG__ && typeof window.__APP_CONFIG__ === 'object' ? window.__APP_CONFIG__ : null;
      const observedCsrf = String(window[${JSON.stringify(CONTEXT_WINDOWS_GLOBAL_KEY)}]?.observedCsrfToken || '').trim();
      const csrf = String(cfg?.csrfToken || observedCsrf || '').trim();
      const withTimeout = (p, ms) => new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout')), ms);
        Promise.resolve(p).then(
          (v) => { clearTimeout(t); resolve(v); },
          (e) => { clearTimeout(t); reject(e); }
        );
      });
      const headers = {
        'content-type': 'application/json',
        'connect-protocol-version': '1',
      };
      if (csrf) headers['x-codeium-csrf-token'] = csrf;
      const listRes = await withTimeout(
        fetch('/exa.language_server_pb.LanguageServerService/GetSidecars', {
          method: 'POST',
          headers,
          body: '{}',
          credentials: 'same-origin',
        }),
        Math.min(3500, ${safeTimeout})
      );
      if (!listRes || !listRes.ok) {
        return { ok: false, status: Number(listRes?.status || 0), error: 'GetSidecars failed' };
      }
      const listBody = await listRes.json().catch(() => null);
      const sidecars = Array.isArray(listBody?.sidecars) ? listBody.sidecars : [];
      const target = sidecars.find((s) => {
        const sid = String(s?.sidecarId || '').trim().toLowerCase();
        return sid === 'usage-monitor/panel' || (sid.includes('usage-monitor') && sid.endsWith('/panel'));
      });
      if (!target || !target.sidecarId || !(Number(target.webPort) > 0)) {
        return { ok: false, notFound: true };
      }
      const authority = String(target.sidecarId).replace(/\\//g, '--').toLowerCase() + '-' + Number(target.webPort);
      let tokenParam = '';
      if (typeof target.baseUrl === 'string' && target.baseUrl) {
        try {
          const parsedBase = new URL(target.baseUrl);
          const tok = parsedBase.searchParams.get('token');
          if (tok) tokenParam = '&token=' + encodeURIComponent(tok);
        } catch {}
      }
      const snapUrl = 'plugin://' + authority + '/api/prism/home-snapshot?' + ${JSON.stringify(queryBase)} + tokenParam;
      const snapRes = await withTimeout(
        fetch(snapUrl, { method: 'GET', credentials: 'omit', cache: 'no-store' }),
        ${safeTimeout}
      );
      if (!snapRes || !snapRes.ok) {
        return { ok: false, status: Number(snapRes?.status || 0), error: 'plugin:// snapshot HTTP ' + Number(snapRes?.status || 0) };
      }
      const data = await snapRes.json().catch(() => null);
      if (data && data.ok === true && data.rollup && typeof data.rollup === 'object') {
        return { ok: true, data };
      }
      return { ok: false, error: 'Invalid plugin:// snapshot payload' };
    } catch (err) {
      return { ok: false, error: String(err?.message || err || 'direct plugin:// error') };
    }
  })()`;
}

/**
 * 构建安全检测表达式：判断一个启动阶段自动打开的本地窗口是否仍处于空白待机主页，
 * 不含活跃对话、模态错误弹窗或未发送草稿，可安全自动关闭。
 *
 * @returns {string}
 */
export function buildSafeLocalWindowAutoCloseCheckExpression() {
  return `(() => {
    try {
      if (typeof window === 'undefined' || typeof document === 'undefined') {
        return { safe: false, reason: 'no_dom' };
      }
      if (window.sshRemote?.kind === 'ssh') {
        return { safe: false, reason: 'is_ssh_window' };
      }
      const path = String(window.location?.pathname || '');
      if (/\\/c\\/[a-f0-9-]{36}(?:[/?#]|$)/i.test(path)) {
        return { safe: false, reason: 'in_conversation' };
      }
      const dialogs = document.querySelectorAll
        ? document.querySelectorAll('[role="alertdialog"], [aria-modal="true"], [role="dialog"]')
        : [];
      for (const dlg of dialogs) {
        if (!dlg || dlg.hidden === true || dlg.getAttribute?.('aria-hidden') === 'true') continue;
        if (dlg.closest?.('[hidden], .hidden, [aria-hidden="true"], [data-ag-owned="1"]')) continue;
        const rect = dlg?.getBoundingClientRect?.();
        if (rect && (rect.width <= 10 || rect.height <= 10)) continue;
        const role = String(dlg.getAttribute?.('role') || '').toLowerCase();
        const isModal =
          role === 'alertdialog' ||
          String(dlg.getAttribute?.('aria-modal') || '').toLowerCase() === 'true';
        const dlgText = String(dlg.textContent || '');
        const isCriticalDialog = /\\b(?:ssh|connection\\s+failed|error|sign\\s*in|authenticate|settings)\\b/i.test(dlgText);
        if (isModal || isCriticalDialog) {
          return { safe: false, reason: 'dialog_open' };
        }
      }
      const inputs = document.querySelectorAll
        ? document.querySelectorAll('[data-lexical-editor="true"], [contenteditable="true"], textarea')
        : [];
      for (const inp of inputs) {
        if (!inp || inp.hidden === true || inp.getAttribute?.('aria-hidden') === 'true') continue;
        if (inp.closest?.('[hidden], .hidden, [aria-hidden="true"], [data-ag-owned="1"]')) continue;
        const rect = inp?.getBoundingClientRect?.();
        if (rect && (rect.width <= 10 || rect.height <= 10)) continue;
        const rawText = typeof inp.value === 'string' ? inp.value : String(inp.textContent || '');
        const cleanText = rawText.replace(/[\\u200B-\\u200D\\u2060\\uFEFF]/g, '').trim();
        const placeholder = String(
          inp.getAttribute?.('aria-placeholder') || inp.getAttribute?.('data-placeholder') || ''
        ).trim();
        if (cleanText.length > 0 && cleanText !== placeholder) {
          return { safe: false, reason: 'draft_present' };
        }
      }
      return { safe: true, reason: 'idle_startup_home' };
    } catch {
      return { safe: false, reason: 'check_error' };
    }
  })()`;
}

/**
 * 从窗口内的 `window.__APP_CONFIG__`、`window.sshRemote` 与标题提取远端 / SSH 主机标识元数据。
 *
 * @param {object|null|undefined} appConfig
 * @param {string} [title='']
 * @param {{ kind?: string, currentHost?: string }|null|undefined} [sshRemote=null]
 * @returns {{ hasExplicitRemoteFlag: boolean, stableHostKey: string, hostLabel: string, bracketedTitleHost: string }}
 */
export function extractRemoteHostMetadata(appConfig, title = '', sshRemote = null) {
  const cfg = appConfig && typeof appConfig === 'object' ? appConfig : {};
  const sshKind = String(sshRemote?.kind || '').trim().toLowerCase();
  const sshHostFromApi = String(sshRemote?.currentHost || '').trim();
  const rawHost = String(
    sshHostFromApi ||
      cfg.sshHost ||
      cfg.sshHostName ||
      cfg.sshAlias ||
      cfg.sshTarget ||
      cfg.remoteHost ||
      cfg.remoteAuthority ||
      cfg.remoteName ||
      ''
  ).trim();
  const cleanHost = rawHost.replace(/^ssh(?:-remote)?\+/i, '').trim();

  let bracketedTitleHost = '';
  const titleText = String(title || '').trim();
  if (titleText) {
    const m = titleText.match(/(?:\[|\()SSH:\s*([^\]\)\r\n]+)(?:\]|\))/i);
    if (m && m[1]) {
      bracketedTitleHost = String(m[1]).trim();
    }
  }

  const hasExplicitRemoteFlag = Boolean(
    sshKind === 'ssh' ||
      Boolean(sshHostFromApi) ||
      cfg.isRemoteControl === true ||
      cfg.isRemote === true ||
      cfg.isSsh === true ||
      /^ssh/i.test(String(cfg.connectionType || cfg.windowMode || '').trim()) ||
      cleanHost ||
      bracketedTitleHost
  );

  const stableHostKey = cleanHost || bracketedTitleHost || '';
  const hostLabel = cleanHost || bracketedTitleHost || '';
  return { hasExplicitRemoteFlag, stableHostKey, hostLabel, bracketedTitleHost };
}

/**
 * 依据三级优先级严格区分本地窗口与 SSH / 远端窗口，避免 2.33.0+ 无 `csrfToken` 或无 `hub_*.json` 时误判本地桌面窗口。
 *
 * @param {{
 *   target: object,
 *   probedInfo?: { origin?: string, csrfToken?: string, observedCsrfToken?: string, appConfig?: object, title?: string }|null,
 *   localHubInfo?: { allPorts?: Set<number>, httpsPorts?: Set<number>, csrfTokens?: Set<string> }|null,
 *   confirmedLocalPorts?: Set<number>|null,
 * }} params
 */
export function classifyWindowTargetEndpoint({
  target,
  probedInfo = null,
  localHubInfo = null,
  confirmedLocalPorts = null,
}) {
  if (!target || target.isIdeWorkbench) {
    return { isRemote: false, endpointId: LOCAL_ENDPOINT_ID, label: '', origin: '', csrfToken: '' };
  }

  let origin = String(probedInfo?.origin || '').trim();
  if (!origin) {
    try {
      const parsed = new URL(String(target.url || ''));
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        origin = parsed.origin;
      }
    } catch {
      origin = '';
    }
  }

  let originPort = 0;
  let originProtocol = '';
  if (origin) {
    try {
      const parsedOrigin = new URL(origin);
      originPort = Number(parsedOrigin.port || 0);
      originProtocol = parsedOrigin.protocol;
    } catch {
      originPort = 0;
      originProtocol = '';
    }
  }

  const allLocalPorts = localHubInfo?.allPorts instanceof Set ? localHubInfo.allPorts : new Set();
  const localHttpPorts = localHubInfo?.httpPorts instanceof Set ? localHubInfo.httpPorts : new Set();
  const localHttpsPorts = localHubInfo?.httpsPorts instanceof Set ? localHubInfo.httpsPorts : new Set();
  const localCsrfTokens = localHubInfo?.csrfTokens instanceof Set ? localHubInfo.csrfTokens : new Set();
  const knownLocalPorts = confirmedLocalPorts instanceof Set ? confirmedLocalPorts : new Set();

  const csrfToken = String(probedInfo?.csrfToken || probedInfo?.observedCsrfToken || '').trim();
  const remoteMeta = extractRemoteHostMetadata(
    probedInfo?.appConfig,
    probedInfo?.title || target.title || '',
    probedInfo?.sshRemote || null
  );

  // 1. 明确命中本机特征（端口或 CSRF 令牌匹配本机 Hub）且无显式远程标记 -> 本地窗口
  const matchesLocalPort = originPort > 0 && (allLocalPorts.has(originPort) || knownLocalPorts.has(originPort));
  const matchesLocalCsrf = Boolean(csrfToken && localCsrfTokens.has(csrfToken));
  if ((matchesLocalPort || matchesLocalCsrf) && !remoteMeta.hasExplicitRemoteFlag) {
    return {
      isRemote: false,
      endpointId: LOCAL_ENDPOINT_ID,
      label: '',
      origin,
      originPort,
      csrfToken,
    };
  }

  // 2. 明确命中远端 / SSH 特征（显式 SSH/Remote 标记，或携带与本机不同的非空 CSRF 令牌）
  const hasDifferentCsrf = Boolean(csrfToken && localCsrfTokens.size > 0 && !localCsrfTokens.has(csrfToken));
  if (remoteMeta.hasExplicitRemoteFlag || hasDifferentCsrf) {
    return {
      isRemote: true,
      origin,
      originPort,
      csrfToken,
      stableHostKey: remoteMeta.stableHostKey,
      hostLabel: remoteMeta.hostLabel || (originPort > 0 ? `SSH:${originPort}` : 'SSH'),
    };
  }

  // 3. 2.33.0+ 省略 csrfToken 时的端口不匹配兜底：按窗口协议匹配对应的本机 Hub 端口集合（http / https）或已确认本地窗口端口
  const isHttpOrigin = originProtocol === 'http:';
  const hasConfirmedLocalDesktopPort =
    (isHttpOrigin ? localHttpPorts.size > 0 : localHttpsPorts.size > 0) ||
    knownLocalPorts.size > 0;
  if (originPort > 0 && hasConfirmedLocalDesktopPort && !matchesLocalPort) {
    return {
      isRemote: true,
      origin,
      originPort,
      csrfToken,
      stableHostKey: remoteMeta.stableHostKey,
      hostLabel: remoteMeta.hostLabel || `SSH:${originPort}`,
    };
  }

  return {
    isRemote: false,
    endpointId: LOCAL_ENDPOINT_ID,
    label: '',
    origin,
    originPort,
    csrfToken,
  };
}

/**
 * 构建无状态、按需执行的窗口内同源 LS RPC 表达式（Tier-2 传输，不常驻修改 `window.fetch`）。
 * 优先使用同源 `window.fetch` (`credentials: 'same-origin'`)；若被鉴权或协议阻断，防御性回退至同源 `/connect-websocket`。
 *
 * @param {string} method
 * @param {object} [body={}]
 * @param {number} [timeoutMs=5000]
 * @returns {string}
 */
export function buildWindowRemoteRpcExpression(method, body = {}, timeoutMs = 5000) {
  const safeTimeout = Math.max(1000, Math.min(30000, Number(timeoutMs) || 5000));
  return `(async () => {
    const methodName = ${JSON.stringify(String(method || ''))};
    const payloadObj = ${JSON.stringify(body && typeof body === 'object' ? body : {})};
    const timeoutMs = ${JSON.stringify(safeTimeout)};
    const servicePath = '/exa.language_server_pb.LanguageServerService/';
    const procedure = servicePath + methodName;
    const origin = String(window.location?.origin || '').replace(/\\/+$/, '');
    if (!origin || !/^https?:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\]):\\d+$/i.test(origin)) {
      return { ok: false, status: 0, error: 'Non-loopback window origin' };
    }
    const csrfToken = String(
      window.__APP_CONFIG__?.csrfToken ||
      window[${JSON.stringify(CONTEXT_WINDOWS_GLOBAL_KEY)}]?.observedCsrfToken ||
      ''
    ).trim();
    const deadlineMs = Date.now() + timeoutMs;

    let fetchErrMsg = '';
    let fetchStatus = 0;
    if (typeof window.fetch === 'function') {
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (csrfToken) headers['x-codeium-csrf-token'] = csrfToken;
        const fetchBudgetMs = Math.max(200, deadlineMs - Date.now());
        const init = {
          method: 'POST',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify(payloadObj),
        };
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
          init.signal = AbortSignal.timeout(fetchBudgetMs);
        }
        const res = await window.fetch(origin + procedure, init);
        fetchStatus = Number(res?.status || 0);
        if (res?.ok) {
          const data = await res.json();
          return { ok: true, status: fetchStatus, transport: 'fetch', data };
        }
        fetchErrMsg = (await res?.text?.().catch(() => '')) || ('HTTP ' + fetchStatus);
      } catch (err) {
        fetchErrMsg = err?.message || 'fetch failed';
      }
    }

    const wsRemainingMs = deadlineMs - Date.now();
    if (wsRemainingMs >= 300 && typeof window.WebSocket === 'function' && window.location?.host) {
      try {
        const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = wsProto + '//' + window.location.host + '/connect-websocket';
        const streamId = 'um_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
        const wsResult = await new Promise((resolve, reject) => {
          let ws = null;
          let timer = null;
          let done = false;
          const finish = (ok, val) => {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            try { ws?.close?.(); } catch {}
            if (ok) resolve(val);
            else reject(val instanceof Error ? val : new Error(String(val || 'ws failed')));
          };
          timer = setTimeout(() => finish(false, new Error('connect-websocket timeout')), wsRemainingMs);
          try {
            ws = new window.WebSocket(wsUrl);
          } catch (err) {
            finish(false, err);
            return;
          }
          ws.addEventListener('open', () => {
            try {
              ws.send(JSON.stringify({
                type: 'start',
                stream: false,
                procedure,
                streamId,
                payload: payloadObj,
              }));
            } catch (err) {
              finish(false, err);
            }
          }, { once: true });
          ws.addEventListener('message', (ev) => {
            try {
              const raw = typeof ev?.data === 'string' ? ev.data : String(ev?.data || '');
              const frame = JSON.parse(raw);
              if (!frame || typeof frame !== 'object') return;
              if (frame.streamId && frame.streamId !== streamId) return;
              if (frame.type === 'error' || frame.error) {
                const msg = typeof frame.error === 'string'
                  ? frame.error
                  : frame.error?.message || frame.message || 'connect-websocket error';
                finish(false, new Error(msg));
                return;
              }
              if (frame.payload !== undefined) {
                finish(true, frame.payload);
                return;
              }
              if (frame.response !== undefined) {
                finish(true, frame.response);
                return;
              }
              if (frame.data !== undefined && frame.type !== 'ping' && frame.type !== 'pong') {
                finish(true, frame.data);
                return;
              }
              if (frame.type === 'end') {
                finish(true, {});
              }
            } catch {
              // 忽略非 JSON 或无关帧
            }
          });
          ws.addEventListener('error', () => finish(false, new Error('connect-websocket error')), { once: true });
          ws.addEventListener('close', () => finish(false, new Error('connect-websocket closed')), { once: true });
        });
        return { ok: true, status: 200, transport: 'ws', data: wsResult };
      } catch (wsErr) {
        return {
          ok: false,
          status: fetchStatus,
          error: fetchErrMsg || wsErr?.message || 'Remote window RPC failed',
        };
      }
    }

    return { ok: false, status: fetchStatus, error: fetchErrMsg || 'Remote window RPC failed' };
  })()`;
}

const MAX_ALLOWED_DYNAMIC_ORIGINS = 64;
const LOOPBACK_DYNAMIC_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/i;
const WINDOWS_PROCESS_SCAN_MAX_PORTS = 16;
const WINDOWS_PROCESS_SCAN_BASE_COOLDOWN_MS = 15_000;

/**
 * Bounded insertion of verified loopback window origins into the dynamic bridge allowlist.
 *
 * @param {Set<string>|null|undefined} allowedDynamicOrigins
 * @param {unknown} rawOrigin
 * @returns {boolean}
 */
export function rememberAllowedDynamicOrigin(allowedDynamicOrigins, rawOrigin) {
  if (!(allowedDynamicOrigins instanceof Set)) return false;
  const origin = String(rawOrigin || '').trim();
  if (!origin || !LOOPBACK_DYNAMIC_ORIGIN_RE.test(origin)) return false;
  if (allowedDynamicOrigins.size >= MAX_ALLOWED_DYNAMIC_ORIGINS && !allowedDynamicOrigins.has(origin)) {
    const oldest = allowedDynamicOrigins.values().next().value;
    if (oldest !== undefined) allowedDynamicOrigins.delete(oldest);
  }
  allowedDynamicOrigins.add(origin);
  return true;
}

/**
 * Runtime secondary verification for Antigravity 2.40+/2.41+ plain HTTP desktop targets:
 * rejects non-local-Hub HTTP pages whose runtime probe confirmed `window.__APP_CONFIG__ === null`
 * (embedded preview pages), and records verified window origins into `allowedDynamicOrigins`.
 */
export function filterVerifiedDesktopHttpTargets({
  targets,
  desktopTargets,
  probedByWsUrl,
  localHubInfo,
  allowedDynamicOrigins,
}) {
  const rejectedHttpWsUrls = new Set();
  for (const target of desktopTargets) {
    const rawUrl = String(target?.url || '').trim();
    if (!/^http:\/\//i.test(rawUrl)) continue;
    const wsUrl = String(target.webSocketDebuggerUrl || '');
    const probedInfo = probedByWsUrl.get(wsUrl) || null;
    let origin = String(probedInfo?.origin || '').trim();
    if (!origin) {
      try {
        origin = new URL(rawUrl).origin;
      } catch {
        origin = '';
      }
    }
    const originPort = Number(LOOPBACK_DYNAMIC_ORIGIN_RE.exec(origin)?.[1] || 0);
    const isKnownLocalHub = Boolean(originPort > 0 && localHubInfo?.allPorts?.has(originPort));
    if (
      !isKnownLocalHub &&
      probedInfo &&
      typeof probedInfo === 'object' &&
      probedInfo.appConfig === null
    ) {
      rejectedHttpWsUrls.add(wsUrl);
      continue;
    }
    rememberAllowedDynamicOrigin(allowedDynamicOrigins, origin);
  }
  if (rejectedHttpWsUrls.size === 0) {
    return { targets, desktopTargets, rejectedCount: 0 };
  }
  return {
    targets: targets.filter((t) => !rejectedHttpWsUrls.has(String(t.webSocketDebuggerUrl || ''))),
    desktopTargets: desktopTargets.filter(
      (t) => !rejectedHttpWsUrls.has(String(t.webSocketDebuggerUrl || ''))
    ),
    rejectedCount: rejectedHttpWsUrls.size,
  };
}

/**
 * Parses `netstat -ano -p TCP` output on Windows (localized-safe: matches LISTENING or 0.0.0.0:0 / [::]:0)
 * for loopback listening ports belonging to known host PIDs.
 *
 * @param {string} netstatOut
 * @param {Map<string, string>} pidToProduct
 * @returns {Array<{ product: string, port: number }>}
 */
export function parseWindowsNetstatListeningPorts(netstatOut, pidToProduct) {
  if (typeof netstatOut !== 'string' || !(pidToProduct instanceof Map) || pidToProduct.size === 0) {
    return [];
  }
  const found = [];
  const seenPorts = new Set();
  for (const rawLine of netstatOut.split(/\r?\n/)) {
    const cols = rawLine.trim().split(/\s+/);
    if (cols.length < 5 || !/^TCP$/i.test(cols[0])) continue;
    const foreignAddr = cols[2] || '';
    const isListening =
      /\bLISTENING\b/i.test(rawLine) || foreignAddr === '0.0.0.0:0' || foreignAddr === '[::]:0';
    if (!isListening) continue;
    const pid = cols[cols.length - 1];
    const product = pidToProduct.get(pid);
    if (!product) continue;
    const addrMatch = /^(?:127\.0\.0\.1|\[::1\]):(\d+)$/.exec(cols[1]);
    if (!addrMatch) continue;
    const port = Number(addrMatch[1]);
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || seenPorts.has(port)) continue;
    seenPorts.add(port);
    found.push({ product, port });
    if (found.length >= WINDOWS_PROCESS_SCAN_MAX_PORTS) break;
  }
  return found;
}

/**
 * 校验桥接请求的 `Origin` 是否来自本机 Antigravity 2.0 HTTPS 回环源或 Antigravity IDE `vscode-file` 源。
 *
 * @param {unknown} origin
 * @returns {boolean}
 */
export function isAllowedBridgeOrigin(origin) {
  const text = String(origin || '').trim();
  return (
    /^https:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/i.test(text) ||
    /^vscode-file:\/\/vscode-app$/i.test(text)
  );
}

/**
 * 固定时间比较两个等长 ASCII 令牌字符串，避免时序侧信道泄露。
 *
 * @param {string} actual
 * @param {string} expected
 * @param {typeof import('node:crypto').timingSafeEqual|null} [timingSafeEqualFn=null]
 * @returns {boolean}
 */
function verifyBridgeToken(actual, expected, timingSafeEqualFn = null) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) return false;
  if (actual.length !== expected.length) return false;
  if (typeof timingSafeEqualFn === 'function') {
    return timingSafeEqualFn(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'));
  }
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * 创建双栖模式桥接与 CDP 热挂载控制器实例。
 *
 * @param {{
 *   handleApiRequest: (pathname: string, method: string, data: Record<string, any>) => Promise<{ status: number, contentType?: string, headers?: Record<string, string>, body: string }>,
 *   readAssetFn: (relPath: string) => Promise<string>,
 *   getSettingsFn?: () => { enableWindowOverlay?: boolean },
 *   getBundleVersionFn?: () => string,
 *   env?: Record<string, string|undefined>,
 *   platform?: string,
 *   homeDir?: string,
 *   pollIntervalMs?: number,
 *   cdpTimeoutMs?: number,
 *   WebSocketImpl?: typeof WebSocket,
 * }} options
 */
export function createWindowBridgeController(options) {
  const {
    handleApiRequest,
    readAssetFn,
    getSettingsFn = loadSettings,
    getBundleVersionFn = computeRuntimeCodeVersion,
    env = process.env,
    platform = process.platform,
    homeDir = homedir(),
    pollIntervalMs = 3000,
    fastPollIntervalMs = 1500,
    cdpTimeoutMs = 3500,
    bootBundleVersion = '',
    onVersionDrift = null,
    leaseFilePath = '',
    WebSocketImpl = globalThis.WebSocket,
    bindRemoteRpcInvoker = false,
    getLocalHubPortsFn = getLocalHubPorts,
    resolveLocalContextRulesFn = null,
    localHostname = '',
    evaluateOnTargetFn = null,
    onRemoteEndpointSynced = null,
    hasOtherHostAliveFn = null,
  } = options || {};

  function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (pid === process.pid) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  }

  const hostRole = env?.USAGE_MONITOR_HOST_PPID ? 'daemon' : 'sidecar';
  const STARTUP_LOCAL_AFTER_SSH_GRACE_MS = 20_000;
  const AUTO_CLOSE_MAX_ATTEMPTS = 3;
  const AUTO_CLOSE_RETRY_INTERVAL_MS = 2_000;
  const seenDesktopTargetFirstSeenMs = new Map();
  const autoCloseStateByLocalWsUrl = new Map();
  let lastAutoCloseEnabled = false;
  const LEASE_PEER_TTL_MS = 30_000;
  const LEASE_PEER_HEARTBEAT_MS = 10_000;
  const MAX_LEASE_PEERS = 32;
  let lastPeerTouchMs = 0;

  function pruneLeasePeers(rawPeers, now = Date.now(), { excludePid = 0 } = {}) {
    if (!rawPeers || typeof rawPeers !== 'object') return {};
    const valid = [];
    for (const [key, entry] of Object.entries(rawPeers)) {
      const pid = Number(key);
      if (!Number.isInteger(pid) || pid <= 0 || pid === excludePid) continue;
      const updatedAtMs = Number(entry?.updatedAtMs || 0);
      const ageMs = now - updatedAtMs;
      if (!(updatedAtMs > 0 && ageMs >= 0 && ageMs < LEASE_PEER_TTL_MS)) continue;
      if (!isPidAlive(pid)) continue;
      valid.push([
        String(pid),
        {
          role: entry?.role === 'daemon' ? 'daemon' : 'sidecar',
          updatedAtMs,
        },
      ]);
    }
    if (valid.length > MAX_LEASE_PEERS) {
      valid.sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs);
      valid.length = MAX_LEASE_PEERS;
    }
    return Object.fromEntries(valid);
  }

  function buildMergedLeasePeers(baseLease = null, { includeSelf = true, now = Date.now() } = {}) {
    const diskLease = leaseFilePath ? loadJson(leaseFilePath, null) : null;
    const mergedRaw = {
      ...(baseLease?.peers && typeof baseLease.peers === 'object' ? baseLease.peers : {}),
      ...(diskLease?.peers && typeof diskLease.peers === 'object' ? diskLease.peers : {}),
    };
    const peers = pruneLeasePeers(mergedRaw, now, { excludePid: includeSelf ? 0 : process.pid });
    if (includeSelf) {
      peers[String(process.pid)] = { role: hostRole, updatedAtMs: now };
      lastPeerTouchMs = now;
    }
    return peers;
  }

  function saveLeaseWithPeers(payload, { includeSelf = true, baseLease = null } = {}) {
    if (!leaseFilePath) return;
    const now = Date.now();
    const peers = buildMergedLeasePeers(baseLease, { includeSelf, now });
    saveJson(leaseFilePath, {
      ...payload,
      peers,
    });
  }

  function touchSelfPeerInLease({ force = false } = {}) {
    if (!leaseFilePath) return;
    const now = Date.now();
    const curLease = loadJson(leaseFilePath, null);
    const selfEntry = curLease?.peers?.[String(process.pid)];
    const selfAgeMs = selfEntry ? now - Number(selfEntry.updatedAtMs || 0) : Infinity;
    if (
      !force &&
      selfAgeMs >= 0 &&
      selfAgeMs < LEASE_PEER_HEARTBEAT_MS &&
      now - lastPeerTouchMs < LEASE_PEER_HEARTBEAT_MS
    ) {
      return;
    }
    try {
      saveLeaseWithPeers(
        curLease && typeof curLease === 'object' ? curLease : { pid: 0, updatedAtMs: 0 },
        { includeSelf: true, baseLease: curLease }
      );
    } catch {
      // Ignore lease peer heartbeat write errors
    }
  }

  function hasOtherLiveUsageMonitorHost(currentLease = null) {
    const lease = currentLease ?? (leaseFilePath ? loadJson(leaseFilePath, null) : null);
    const leasePid = Number(lease?.pid || 0);
    if (leasePid > 0 && leasePid !== process.pid && isPidAlive(leasePid)) {
      return true;
    }
    if (typeof hasOtherHostAliveFn === 'function') {
      try {
        return Boolean(hasOtherHostAliveFn());
      } catch {
        return false;
      }
    }
    if (!lease || typeof lease !== 'object') return false;
    const liveOtherPeers = pruneLeasePeers(lease.peers, Date.now(), { excludePid: process.pid });
    return Object.keys(liveOtherPeers).length > 0;
  }

  let server = null;
  let serverStartPromise = null;
  let bridgePort = 0;
  let bridgeToken = '';
  let pollTimer = null;
  let initialTimer = null;
  let stopped = false;
  let syncInFlight = null;
  let hadInjectedTargets = false;
  let hadInjectedChatFrames = false;
  let cdpFallbackActive = false;
  const argvUpdatedThisBoot = false;
  const argvConfigured = false;
  const launcherConfigured = false;
  const hasReadOnlyShortcuts = false;
  const canRelaunch = false;
  let lastPersistedLeaseSig = '';
  let lastBridgeStatus = {
    state: 'pending',
    enabled: true,
    aliveCount: 0,
    targets: 0,
    argvUpdatedThisBoot: false,
    argvConfigured: false,
    launcherConfigured: false,
    hasReadOnlyShortcuts: false,
    canRelaunch: false,
    updatedAtMs: 0,
  };
  let hadContextWindows = false;
  let contextWindowBootId = `${process.pid}:${Date.now()}`;
  const cachedBackendCtxModelsByEndpoint = new Map();
  const targetClassifyCache = new Map();
  let nodeDepsPromise = null;
  const allowedDynamicOrigins = new Set();
  const recoveredWinPorts = new Set();
  const winScanState = { lastScanAtMs: 0, consecutiveMisses: 0, staleSig: '' };
  let persistedAssetCache = null;
  let inFlightAssetLoad = null;

  function isAllowedLocalHubHttpOrigin(origin) {
    const match = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/i.exec(String(origin || '').trim());
    if (!match || typeof getLocalHubPortsFn !== 'function') return false;
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
    try {
      const hubInfo = getLocalHubPortsFn();
      return Boolean(hubInfo?.httpPorts?.has(port) || hubInfo?.allPorts?.has(port));
    } catch {
      return false;
    }
  }

  async function getBridgeAssets(ver) {
    const key = String(ver || '');
    if (persistedAssetCache && persistedAssetCache.bundleVersion === key) {
      return persistedAssetCache;
    }
    if (inFlightAssetLoad && inFlightAssetLoad.bundleVersion === key) {
      return inFlightAssetLoad.promise;
    }
    const loadPromise = Promise.all([
      readAssetFn('styles.css'),
      readAssetFn('app.js'),
    ])
      .then(([stylesCss, appJs]) => {
        const loaded = { bundleVersion: key, stylesCss, appJs };
        persistedAssetCache = loaded;
        return loaded;
      })
      .finally(() => {
        if (inFlightAssetLoad?.promise === loadPromise) {
          inFlightAssetLoad = null;
        }
      });
    inFlightAssetLoad = { bundleVersion: key, promise: loadPromise };
    return loadPromise;
  }

  async function loadNodeDeps() {
    if (!nodeDepsPromise) {
      nodeDepsPromise = Promise.all([
        import('node:http'),
        import('node:crypto'),
        import('node:os'),
      ]).then(([httpMod, cryptoMod, osMod]) => ({
        http: httpMod.default || httpMod,
        crypto: cryptoMod.default || cryptoMod,
        os: osMod.default || osMod,
      }));
    }
    return nodeDepsPromise;
  }

  function applyCorsHeaders(res, origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      `Content-Type, X-Usage-Monitor-Token, ${WINDOW_BRIDGE_ENDPOINT_HEADER}`
    );
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Max-Age', '600');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Cache-Control', 'no-store');
  }

  function invokeApiHandler(pathname, method, data, endpointId) {
    const authoritativeEndpointId = endpointId || LOCAL_ENDPOINT_ID;
    return handleApiRequest(pathname, method, data, { endpointId: authoritativeEndpointId });
  }

  async function executeRpcBatch(rpcBatch, authoritativeEndpointId = LOCAL_ENDPOINT_ID) {
    const responses = [];
    for (const item of rpcBatch) {
      const reqId = String(item?.id || '');
      if (!reqId) continue;
      try {
        const parsedUrl = new URL(String(item.path || '/'), 'http://127.0.0.1');
        if (!ALLOWED_BRIDGE_PATHS.has(parsedUrl.pathname)) {
          responses.push({ id: reqId, ok: false, status: 404, error: 'Not found' });
          continue;
        }
        const method = String(item.method || 'GET').toUpperCase();
        const reqData =
          method === 'GET'
            ? Object.fromEntries(parsedUrl.searchParams.entries())
            : item.body && typeof item.body === 'object'
              ? item.body
              : {};
        const out = await invokeApiHandler(
          parsedUrl.pathname,
          method,
          reqData,
          authoritativeEndpointId
        );
        const status = Number(out?.status || 200);
        const parsedBody = out?.body ? JSON.parse(out.body) : {};
        if (status >= 200 && status < 300) {
          responses.push({ id: reqId, ok: true, status, data: parsedBody });
        } else {
          responses.push({
            id: reqId,
            ok: false,
            status,
            error: parsedBody?.error || `HTTP ${status}`,
          });
        }
      } catch (err) {
        responses.push({
          id: reqId,
          ok: false,
          status: 500,
          error: err?.message || 'Internal bridge error',
        });
      }
    }
    return responses;
  }

  async function ensureBridgeServer() {
    if (server && bridgePort > 0) {
      return { port: bridgePort, token: bridgeToken };
    }
    if (serverStartPromise) {
      return serverStartPromise;
    }
    serverStartPromise = (async () => {
      const { http, crypto } = await loadNodeDeps();
      const persistedLease = leaseFilePath ? loadJson(leaseFilePath, null) : null;
      const persistedToken = String(persistedLease?.bridgeToken || '').trim();
      const persistedPort = Number(persistedLease?.bridgePort || 0);
      if (!bridgeToken) {
        bridgeToken = /^[0-9a-f]{64}$/i.test(persistedToken)
          ? persistedToken
          : crypto.randomBytes(32).toString('hex');
      }

      const srv = http.createServer((req, res) => {
        // 注意：主窗口为 https://127.0.0.1，桥接为 http://127.0.0.1，跨协议请求在 Chromium 中必然携带
        // Sec-Fetch-Site: cross-site；此处通过严格 Origin 白名单 + Host 校验 + 256-bit 随机令牌保障回环安全。
        const origin = String(req.headers.origin || '').trim();
        if (
          !isAllowedBridgeOrigin(origin) &&
          !allowedDynamicOrigins.has(origin) &&
          !isAllowedLocalHubHttpOrigin(origin)
        ) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Forbidden origin' }));
          return;
        }

        const hostHeader = String(req.headers.host || '').trim().toLowerCase();
        if (
          hostHeader &&
          hostHeader !== `127.0.0.1:${bridgePort}` &&
          hostHeader !== `localhost:${bridgePort}` &&
          hostHeader !== `[::1]:${bridgePort}`
        ) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Forbidden host' }));
          return;
        }

        applyCorsHeaders(res, origin);

        const method = String(req.method || 'GET').toUpperCase();
        if (method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        let parsedUrl;
        try {
          parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${bridgePort}`);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Malformed URL' }));
          return;
        }

        if (!ALLOWED_BRIDGE_PATHS.has(parsedUrl.pathname)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not found' }));
          return;
        }

        const headerToken = String(req.headers['x-usage-monitor-token'] || '');
        if (!verifyBridgeToken(headerToken, bridgeToken, crypto.timingSafeEqual)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid bridge token' }));
          return;
        }

        const headerEndpointRaw = String(
          req.headers[WINDOW_BRIDGE_ENDPOINT_HEADER.toLowerCase()] || ''
        ).trim();
        const queryEndpointRaw = String(parsedUrl.searchParams.get('endpointId') || '').trim();
        const requestedEndpointRaw = headerEndpointRaw || queryEndpointRaw;
        const normalizedReqEndpoint = requestedEndpointRaw
          ? normalizeEndpointId(requestedEndpointRaw)
          : LOCAL_ENDPOINT_ID;
        if (normalizedReqEndpoint === null) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid endpointId' }));
          return;
        }

        if (method === 'GET') {
          const queryData = Object.fromEntries(parsedUrl.searchParams.entries());
          Promise.resolve(invokeApiHandler(parsedUrl.pathname, 'GET', queryData, normalizedReqEndpoint))
            .then((out) => {
              const hdrs = {
                'Content-Type': out.contentType || 'application/json',
                ...(out.headers || {}),
              };
              res.writeHead(out.status || 200, hdrs);
              res.end(out.body);
            })
            .catch((err) => {
              if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
              }
              res.end(
                JSON.stringify({
                  error: 'Internal bridge error',
                  detail: String(err?.message || err || ''),
                })
              );
            });
          return;
        }

        if (method !== 'POST') {
          res.writeHead(405, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Method not allowed' }));
          return;
        }

        const maxBodyBytes =
          parsedUrl.pathname === '/api/export-file'
            ? BRIDGE_MAX_EXPORT_BODY_BYTES
            : BRIDGE_MAX_BODY_BYTES;
        const chunks = [];
        let totalBytes = 0;
        let aborted = false;
        req.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > maxBodyBytes) {
            aborted = true;
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Payload too large' }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => {
          if (aborted) return;
          let bodyObj = {};
          try {
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            bodyObj = raw ? JSON.parse(raw) : {};
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid JSON body' }));
            return;
          }
          Promise.resolve(invokeApiHandler(parsedUrl.pathname, 'POST', bodyObj, normalizedReqEndpoint))
            .then((out) => {
              const hdrs = {
                'Content-Type': out.contentType || 'application/json',
                ...(out.headers || {}),
              };
              res.writeHead(out.status || 200, hdrs);
              res.end(out.body);
            })
            .catch((err) => {
              if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
              }
              res.end(
                JSON.stringify({
                  error: 'Internal bridge error',
                  detail: String(err?.message || err || ''),
                })
              );
            });
        });
      });

      const listenOnLoopback = (targetPort) =>
        new Promise((resolve, reject) => {
          const onErr = (err) => {
            srv.removeListener('listening', onListening);
            reject(err);
          };
          const onListening = () => {
            srv.removeListener('error', onErr);
            resolve();
          };
          srv.once('error', onErr);
          srv.once('listening', onListening);
          srv.listen(targetPort, '127.0.0.1');
        });

      const preferredPort =
        Number.isInteger(persistedPort) && persistedPort >= 1024 && persistedPort <= 65535
          ? persistedPort
          : 0;
      if (preferredPort > 0) {
        try {
          await listenOnLoopback(preferredPort);
        } catch {
          await listenOnLoopback(0);
        }
      } else {
        await listenOnLoopback(0);
      }
      srv.unref?.();
      const addr = srv.address();
      bridgePort = typeof addr === 'object' && addr ? Number(addr.port || 0) : 0;
      server = srv;
      if (leaseFilePath && bridgePort > 0) {
        saveLeaseWithPeers({
          pid: process.pid,
          bundleVersion: String(getBundleVersionFn() || ''),
          bridgePort,
          bridgeToken,
          updatedAtMs: Date.now(),
        });
      }
      return { port: bridgePort, token: bridgeToken };
    })().finally(() => {
      serverStartPromise = null;
    });

    return serverStartPromise;
  }

  function findActiveDevToolsPorts() {
    const candidates = resolveDevToolsPortCandidates(env, platform, homeDir);
    const ports = [];
    const seen = new Set();
    for (const filePath of candidates) {
      try {
        if (!existsSync(filePath)) continue;
        const port = parseDevToolsPortFile(readFileSync(filePath, 'utf8'));
        if (port && !seen.has(port)) {
          seen.add(port);
          ports.push(port);
        }
      } catch {
        // 忽略不可读候选文件
      }
    }
    const rawExplicitPorts = String(env?.ANTIGRAVITY_DEVTOOLS_PORT || '').trim();
    if (rawExplicitPorts) {
      for (const token of rawExplicitPorts.split(/[\s,]+/)) {
        if (!/^\d+$/.test(token)) continue;
        const p = Number(token);
        if (Number.isInteger(p) && p > 0 && p <= 65535 && !seen.has(p)) {
          seen.add(p);
          ports.push(p);
        }
      }
    }
    return ports;
  }

  async function closeDevToolsTargetViaHttp(wsUrl, explicitTargetId = '', timeoutMs = 1500) {
    try {
      const parsed = new URL(String(wsUrl || ''));
      const cdpPort = Number(parsed.port || 0);
      const pathMatch = parsed.pathname.match(/\/devtools\/page\/([^/?#]+)/i);
      const targetId = String(explicitTargetId || (pathMatch ? decodeURIComponent(pathMatch[1]) : '')).trim();
      if (!cdpPort || !targetId) return false;
      const { http } = await loadNodeDeps();
      return await new Promise((resolve) => {
        let settled = false;
        const finish = (ok) => {
          if (settled) return;
          settled = true;
          resolve(ok);
        };
        const req = http.get(
          {
            hostname: '127.0.0.1',
            port: cdpPort,
            path: `/json/close/${encodeURIComponent(targetId)}`,
            agent: false,
            headers: { Connection: 'close' },
          },
          (res) => {
            res.resume();
            finish(res.statusCode >= 200 && res.statusCode < 300);
          }
        );
        req.setTimeout(timeoutMs, () => {
          req.destroy();
          finish(false);
        });
        req.on('error', () => finish(false));
      });
    } catch {
      return false;
    }
  }

  async function fetchLocalDevToolsJson(cdpPort, urlPath, timeoutMs = 1500) {
    const { http } = await loadNodeDeps();
    const rawBody = await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(val);
      };
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port: cdpPort,
          path: urlPath,
          agent: false,
          headers: { Connection: 'close' },
        },
        (res) => {
          res.on('error', (err) => finish(err));
          res.on('aborted', () => finish(new Error(`CDP ${urlPath} aborted`)));
          if (res.statusCode !== 200) {
            res.resume();
            finish(new Error(`CDP HTTP ${res.statusCode}`));
            return;
          }
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            text += chunk;
          });
          res.on('end', () => {
            if (res.complete === false) {
              finish(new Error(`CDP ${urlPath} incomplete`));
              return;
            }
            finish(null, text);
          });
          res.on('close', () => {
            if (!settled && res.complete === false) {
              finish(new Error(`CDP ${urlPath} incomplete`));
            }
          });
        }
      );
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`CDP ${urlPath} timeout`)));
      req.on('error', (err) => finish(err));
    });
    return JSON.parse(rawBody);
  }

  async function tryRecoverStaleWindowsCdpPorts(stalePorts) {
    if (platform !== 'win32' || !Array.isArray(stalePorts) || stalePorts.length === 0) return [];
    const staleSig = stalePorts.join(',');
    const nowMs = Date.now();
    if (winScanState.staleSig !== staleSig) {
      winScanState.staleSig = staleSig;
      winScanState.consecutiveMisses = 0;
      winScanState.lastScanAtMs = 0;
    }
    const cooldownMs =
      winScanState.consecutiveMisses <= 1
        ? WINDOWS_PROCESS_SCAN_BASE_COOLDOWN_MS
        : winScanState.consecutiveMisses === 2
          ? WINDOWS_PROCESS_SCAN_BASE_COOLDOWN_MS * 4
          : WINDOWS_PROCESS_SCAN_BASE_COOLDOWN_MS * 20;
    if (winScanState.lastScanAtMs > 0 && nowMs - winScanState.lastScanAtMs < cooldownMs) {
      return [...recoveredWinPorts];
    }
    winScanState.lastScanAtMs = nowMs;
    try {
      const { execFile } = await import('node:child_process');
      const runCmd = (cmd, args) =>
        new Promise((resolve, reject) => {
          execFile(
            cmd,
            args,
            { timeout: 2500, windowsHide: true, maxBuffer: 512 * 1024 },
            (err, stdout) => (err ? reject(err) : resolve(String(stdout || '')))
          );
        });
      const taskOut = await runCmd('tasklist', ['/FO', 'CSV', '/NH']);
      const pidToProduct = new Map();
      for (const line of taskOut.split(/\r?\n/)) {
        const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
        if (!m) continue;
        const img = m[1].toLowerCase();
        if (img.includes('antigravity')) {
          pidToProduct.set(m[2], img.includes('ide') ? 'ide' : 'desktop');
        }
      }
      if (pidToProduct.size === 0) {
        winScanState.consecutiveMisses += 1;
        return [];
      }
      const netstatOut = await runCmd('netstat', ['-ano', '-p', 'TCP']);
      const candidates = parseWindowsNetstatListeningPorts(netstatOut, pidToProduct);
      const valid = [];
      for (const cand of candidates) {
        if (stalePorts.includes(cand.port)) continue;
        try {
          const ver = await fetchLocalDevToolsJson(cand.port, '/json/version', 900);
          const bWs = String(ver?.webSocketDebuggerUrl || '');
          if (/\/devtools\/browser\/[^\s/]+$/i.test(bWs)) {
            valid.push(cand.port);
          }
        } catch {
          // Ignore non-browser / Node inspector ports
        }
      }
      recoveredWinPorts.clear();
      for (const p of valid) recoveredWinPorts.add(p);
      winScanState.consecutiveMisses = valid.length > 0 ? 0 : winScanState.consecutiveMisses + 1;
      return valid;
    } catch {
      winScanState.consecutiveMisses += 1;
      return [];
    }
  }

  async function listMainWindowTargets(cdpPort) {
    const parsed = await fetchLocalDevToolsJson(cdpPort, '/json/list', 1500);
    if (!Array.isArray(parsed)) return [];
    const associated = associateSidecarWebviewTargets(
      parsed,
      associateIdeIframeRoutes(
        parsed,
        parsed.filter(isAntigravityMainPageTarget),
        { lsAddr: lsRuntimeEndpoint.addr, cdpPort }
      ),
      { cdpPort }
    );
    const localHubPorts =
      typeof getLocalHubPortsFn === 'function' ? getLocalHubPortsFn()?.allPorts : null;
    for (const mainT of associated) {
      try {
        const parsedMain = new URL(String(mainT?.url || ''));
        const mainOrigin = parsedMain.origin;
        const mainPort = Number(parsedMain.port || 0);
        if (
          parsedMain.protocol === 'https:' ||
          (parsedMain.protocol === 'http:' && mainPort > 0 && localHubPorts?.has?.(mainPort))
        ) {
          rememberAllowedDynamicOrigin(allowedDynamicOrigins, mainOrigin);
        }
      } catch {
        // Ignore non-HTTP main target URLs (e.g., vscode-file://)
      }
      if (Array.isArray(mainT.ideChatTargets)) {
        for (const ct of mainT.ideChatTargets) {
          rememberAllowedDynamicOrigin(allowedDynamicOrigins, ct.origin);
        }
      }
    }
    return associated;
  }

  function collectAllChatDebuggerUrls(mainTargets) {
    const urls = [];
    const seen = new Set();
    for (const t of mainTargets) {
      if (!Array.isArray(t?.ideChatTargets)) continue;
      for (const ct of t.ideChatTargets) {
        const wsUrl = String(ct?.webSocketDebuggerUrl || '').trim();
        if (wsUrl && !seen.has(wsUrl)) {
          seen.add(wsUrl);
          urls.push(wsUrl);
        }
      }
    }
    return urls;
  }

  async function collectAllMainWindowTargets(cdpPorts) {
    const settled = await Promise.allSettled(cdpPorts.map((p) => listMainWindowTargets(p)));
    let reachableCount = 0;
    const merged = [];
    const seenWs = new Set();
    for (const item of settled) {
      if (item.status === 'fulfilled') {
        reachableCount += 1;
        for (const target of item.value) {
          const wsKey = String(target.webSocketDebuggerUrl || '');
          if (wsKey && !seenWs.has(wsKey)) {
            seenWs.add(wsKey);
            merged.push(target);
          }
        }
      }
    }
    return { reachableCount, targets: merged };
  }

  async function evaluateOnTarget(wsUrl, expression, timeoutMsOverride = 0) {
    const perfT0 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
    const WS = WebSocketImpl || globalThis.WebSocket;
    if (typeof WS !== 'function') {
      throw new Error('WebSocket runtime unavailable');
    }
    const effectiveTimeoutMs = Math.max(500, Number(timeoutMsOverride) || cdpTimeoutMs);
    let ws = null;
    let timer = null;
    try {
      ws = new WS(wsUrl);
      const evalResult = await new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('CDP Runtime.evaluate timeout'));
        }, effectiveTimeoutMs);

        const onOpen = () => {
          try {
            ws.send(
              JSON.stringify({
                id: 1,
                method: 'Runtime.evaluate',
                params: {
                  expression,
                  returnByValue: true,
                  awaitPromise: true,
                },
              })
            );
          } catch (err) {
            reject(err);
          }
        };

        const onMessage = (ev) => {
          try {
            const raw = typeof ev?.data === 'string' ? ev.data : String(ev?.data || '');
            const msg = JSON.parse(raw);
            if (msg && msg.id === 1) {
              resolve(msg);
            }
          } catch {
            // 忽略无关事件帧
          }
        };

        const onError = (err) => {
          reject(err instanceof Error ? err : new Error('CDP WebSocket error'));
        };

        ws.addEventListener('open', onOpen, { once: true });
        ws.addEventListener('message', onMessage);
        ws.addEventListener('error', onError, { once: true });
      });
      return evalResult;
    } finally {
      if (timer) clearTimeout(timer);
      if (ws) {
        try {
          ws.close();
        } catch {
          // 忽略关闭异常
        }
      }
      const perfNow = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      recordBackendPerfSpan('bridge.cdpEval', Math.max(0, perfNow - perfT0));
    }
  }

  function updateBridgeStatus(nextState, { enabled = true, aliveCount = 0, targets = 0, leasedBySelf = false, bundleVersion = '', prevLease = null } = {}) {
    lastBridgeStatus = {
      state: nextState,
      enabled: Boolean(enabled),
      aliveCount: Number(aliveCount || 0),
      targets: Number(targets || 0),
      argvUpdatedThisBoot: Boolean(argvUpdatedThisBoot),
      argvConfigured: Boolean(argvConfigured || launcherConfigured),
      launcherConfigured: Boolean(launcherConfigured || argvConfigured),
      hasReadOnlyShortcuts: Boolean(hasReadOnlyShortcuts),
      canRelaunch: Boolean(canRelaunch),
      updatedAtMs: Date.now(),
    };
    if (leasedBySelf && leaseFilePath) {
      const sig = `${nextState}:${lastBridgeStatus.aliveCount}:${lastBridgeStatus.targets}:${lastBridgeStatus.argvUpdatedThisBoot ? 1 : 0}:${lastBridgeStatus.launcherConfigured ? 1 : 0}:${lastBridgeStatus.hasReadOnlyShortcuts ? 1 : 0}:${lastBridgeStatus.canRelaunch ? 1 : 0}`;
      if (sig !== lastPersistedLeaseSig) {
        lastPersistedLeaseSig = sig;
        saveLeaseWithPeers(
          {
            pid: process.pid,
            bundleVersion,
            bridgePort: bridgePort > 0 ? bridgePort : Number(prevLease?.bridgePort || 0) || undefined,
            bridgeToken: bridgeToken || String(prevLease?.bridgeToken || '') || undefined,
            syncState: lastBridgeStatus.state,
            aliveCount: lastBridgeStatus.aliveCount,
            targets: lastBridgeStatus.targets,
            argvUpdatedThisBoot: lastBridgeStatus.argvUpdatedThisBoot,
            argvConfigured: lastBridgeStatus.argvConfigured,
            launcherConfigured: lastBridgeStatus.launcherConfigured,
            hasReadOnlyShortcuts: lastBridgeStatus.hasReadOnlyShortcuts,
            canRelaunch: lastBridgeStatus.canRelaunch,
            updatedAtMs: Date.now(),
          },
          { baseLease: prevLease }
        );
      }
    }
  }

  async function resolveFallbackRulesForEndpoint(endpointId, contextWindows) {
    if (!contextWindows || !Object.keys(contextWindows).length) {
      return { verified: false, rules: {}, catalog: null };
    }
    const epObj =
      endpointId && endpointId !== LOCAL_ENDPOINT_ID
        ? getRegisteredRemoteEndpoint(endpointId)
        : null;
    if (!epObj && typeof resolveLocalContextRulesFn === 'function') {
      try {
        const custom = await resolveLocalContextRulesFn(contextWindows);
        if (custom && typeof custom === 'object') {
          return {
            verified: custom.verified !== false,
            rules: custom.rules && typeof custom.rules === 'object' ? custom.rules : {},
            catalog: custom.catalog || null,
          };
        }
      } catch {
        return { verified: false, rules: {}, catalog: null };
      }
    }
    if (!epObj && (!lsRuntimeEndpoint.baseUrl || lsRuntimeEndpoint.addr === 'test.invalid')) {
      return { verified: false, rules: {}, catalog: null };
    }
    const cacheKey = epObj ? epObj.id : LOCAL_ENDPOINT_ID;
    let cached = cachedBackendCtxModelsByEndpoint.get(cacheKey) || {
      expiresAt: 0,
      verified: false,
      models: [],
      catalog: null,
    };
    if (Date.now() >= cached.expiresAt) {
      try {
        const [stRes, cat] = await Promise.all([
          callLsRpc('GetUserStatus', {}, 2000, epObj),
          getContextModelCatalog(epObj),
        ]);
        const cfgs = stRes?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
        if (Array.isArray(cfgs)) {
          cached = {
            expiresAt: Date.now() + 10_000,
            verified: true,
            models: getContextWindowModels(cfgs, cat),
            catalog: cat || null,
          };
          cachedBackendCtxModelsByEndpoint.delete(cacheKey);
          if (cachedBackendCtxModelsByEndpoint.size >= 16) {
            const oldestKey = cachedBackendCtxModelsByEndpoint.keys().next().value;
            if (oldestKey !== undefined) cachedBackendCtxModelsByEndpoint.delete(oldestKey);
          }
          cachedBackendCtxModelsByEndpoint.set(cacheKey, cached);
        }
      } catch {
        // 忽略瞬态 LS 查询失败，保留上次缓存或交由调用方回退
      }
    }
    if (cached.verified) {
      return {
        verified: true,
        rules:
          cached.models.length > 0 ? resolveContextWindowRules(cached.models, contextWindows) : {},
        catalog: cached.catalog || null,
      };
    }
    return { verified: false, rules: {}, catalog: null };
  }

  async function runSyncInternal({ forceReinject = false } = {}) {
    if (stopped) return { ok: false, reason: 'stopped' };
    const bundleVersion = String(getBundleVersionFn() || '');
    if (bootBundleVersion && bundleVersion && bundleVersion !== String(bootBundleVersion)) {
      onVersionDrift?.();
      return { ok: false, reason: 'version_drift_restarting', injected: 0 };
    }

    const curSettings = getSettingsFn() || {};
    const mountMode = normalizeWindowMountMode(
      curSettings.windowMountMode,
      curSettings.enableWindowOverlay
    );
    const enabled = Boolean(curSettings.enableWindowOverlay !== false && mountMode !== 'sidebar');
    const contextWindows = curSettings.modelContextWindows || {};
    const hasContextWindows = Object.keys(contextWindows).length > 0;
    const ctxMainEnabled = curSettings.contextWindowMainEnabled !== false;
    const ctxSwarmEnabled = curSettings.contextWindowSwarmEnabled === true;
    const needsMainCdpContext = hasContextWindows && ctxMainEnabled;
    const needsAnyCdpContext = hasContextWindows && (ctxMainEnabled || ctxSwarmEnabled);

    let leasedBySelf = false;
    let currentLease = null;
    if ((enabled || needsAnyCdpContext) && leaseFilePath && !forceReinject) {
      const lease = loadJson(leaseFilePath, null);
      currentLease = lease;
      const leasePid = Number(lease?.pid || 0);
      const leaseAgeMs = Date.now() - Number(lease?.updatedAtMs || 0);
      if (leasePid > 0 && leasePid !== process.pid && leaseAgeMs >= 0 && leaseAgeMs < 9000 && isPidAlive(leasePid)) {
        const leaseVerNum = Number(lease?.bundleVersion) || 0;
        const myVerNum = Number(bundleVersion) || 0;
        if (leaseVerNum > myVerNum) {
          onVersionDrift?.();
          return { ok: false, enabled: true, reason: 'older_than_leader', injected: 0 };
        }
        if (leaseVerNum === myVerNum || String(lease?.bundleVersion || '') === bundleVersion) {
          const mergedConfigured = Boolean(
            lease?.launcherConfigured || lease?.argvConfigured || launcherConfigured || argvConfigured
          );
          lastBridgeStatus = {
            state: String(lease?.syncState || 'active'),
            enabled: Boolean(enabled),
            aliveCount: Number(lease?.aliveCount || 0),
            targets: Number(lease?.targets || 0),
            argvUpdatedThisBoot: Boolean(lease?.argvUpdatedThisBoot || argvUpdatedThisBoot),
            argvConfigured: mergedConfigured,
            launcherConfigured: mergedConfigured,
            hasReadOnlyShortcuts: Boolean(lease?.hasReadOnlyShortcuts || hasReadOnlyShortcuts),
            canRelaunch: Boolean(lease?.canRelaunch ?? canRelaunch),
            updatedAtMs: Date.now(),
          };
          return { ok: true, enabled: true, reason: 'follower_yield', leaderPid: leasePid, injected: 0 };
        }
      }
      leasedBySelf = true;
      const mergedLauncherConfigured = Boolean(argvConfigured || launcherConfigured);
      lastPersistedLeaseSig = `${lastBridgeStatus.state}:${lastBridgeStatus.aliveCount}:${lastBridgeStatus.targets}:${Boolean(argvUpdatedThisBoot) ? 1 : 0}:${mergedLauncherConfigured ? 1 : 0}:${Boolean(hasReadOnlyShortcuts) ? 1 : 0}:${Boolean(canRelaunch) ? 1 : 0}`;
      saveLeaseWithPeers(
        {
          pid: process.pid,
          bundleVersion,
          bridgePort: bridgePort > 0 ? bridgePort : Number(lease?.bridgePort || 0) || undefined,
          bridgeToken: bridgeToken || String(lease?.bridgeToken || '') || undefined,
          syncState: lastBridgeStatus.state,
          aliveCount: lastBridgeStatus.aliveCount,
          targets: lastBridgeStatus.targets,
          argvUpdatedThisBoot: Boolean(argvUpdatedThisBoot),
          argvConfigured: mergedLauncherConfigured,
          launcherConfigured: mergedLauncherConfigured,
          hasReadOnlyShortcuts: Boolean(hasReadOnlyShortcuts),
          canRelaunch: Boolean(canRelaunch),
          updatedAtMs: Date.now(),
        },
        { baseLease: lease }
      );
    }

    const cdpPorts = findActiveDevToolsPorts();
    if (!cdpPorts.length) {
      pruneStaleRemoteEndpoints(new Set());
      const missingReason = detectHeadlessRemoteHost(env, platform) ? 'remote_host' : 'no_devtools_port';
      updateBridgeStatus(enabled || needsMainCdpContext ? missingReason : 'disabled', {
        enabled,
        leasedBySelf,
        bundleVersion,
        prevLease: currentLease,
      });
      return { ok: false, enabled, reason: missingReason, injected: 0 };
    }

    let { reachableCount, targets } = await collectAllMainWindowTargets(cdpPorts);
    if (reachableCount === 0 && platform === 'win32') {
      const recoveredPorts = await tryRecoverStaleWindowsCdpPorts(cdpPorts);
      if (recoveredPorts.length > 0) {
        const retry = await collectAllMainWindowTargets(recoveredPorts);
        reachableCount = retry.reachableCount;
        targets = retry.targets;
      }
    }
    if (reachableCount === 0) {
      pruneStaleRemoteEndpoints(new Set());
      const unreachableReason = detectHeadlessRemoteHost(env, platform) ? 'remote_host' : 'cdp_unreachable';
      updateBridgeStatus(enabled || needsMainCdpContext ? unreachableReason : 'disabled', {
        enabled,
        leasedBySelf,
        bundleVersion,
        prevLease: currentLease,
      });
      return { ok: false, enabled, reason: unreachableReason, injected: 0 };
    }
    if (!targets.length) {
      pruneStaleRemoteEndpoints(new Set());
      updateBridgeStatus(enabled ? 'no_targets' : 'disabled', {
        enabled,
        leasedBySelf,
        bundleVersion,
        prevLease: currentLease,
      });
      return { ok: true, enabled, reason: 'no_targets', injected: 0 };
    }

    if (
      !enabled &&
      !needsAnyCdpContext &&
      !hadContextWindows &&
      !hadInjectedTargets &&
      !hadInjectedChatFrames &&
      !forceReinject
    ) {
      pruneStaleRemoteEndpoints(new Set());
      updateBridgeStatus('disabled', {
        enabled: false,
        targets: targets.length,
        leasedBySelf,
        bundleVersion,
        prevLease: currentLease,
      });
      return { ok: true, enabled: false, removed: 0 };
    }

    const classifyExpr = `(async () => {
      try {
        const cfg = typeof window !== 'undefined' && window.__APP_CONFIG__ && typeof window.__APP_CONFIG__ === 'object'
          ? window.__APP_CONFIG__
          : null;
        const observedCsrf = String(
          (typeof window !== 'undefined' && window[${JSON.stringify(CONTEXT_WINDOWS_GLOBAL_KEY)}]?.observedCsrfToken) || ''
        ).trim();
        let sshRemoteKind = '';
        let sshCurrentHost = '';
        if (typeof window !== 'undefined' && window.sshRemote && typeof window.sshRemote === 'object') {
          sshRemoteKind = String(window.sshRemote.kind || '').trim();
          if (sshRemoteKind === 'ssh' && typeof window.sshRemote.getState === 'function') {
            try {
              const st = await Promise.race([
                Promise.resolve(window.sshRemote.getState()),
                new Promise((resolve) => setTimeout(() => resolve(null), 600)),
              ]);
              if (st && typeof st === 'object') {
                sshCurrentHost = String(
                  st.currentHost ||
                    (Array.isArray(st.connectedHosts) && st.connectedHosts.length === 1
                      ? st.connectedHosts[0]
                      : '') ||
                    ''
                ).trim();
              }
            } catch {}
          }
        }
        if (sshRemoteKind === 'ssh' && !sshCurrentHost && typeof document !== 'undefined') {
          try {
            const els = document.querySelectorAll ? document.querySelectorAll('button, [role="button"], span, div') : [];
            for (const el of els) {
              if (!el || el.children?.length > 3) continue;
              const txt = String(el.textContent || '').trim();
              if (txt.length > 5 && txt.length <= 72) {
                const m = txt.match(/^SSH:\\s*([a-zA-Z0-9._:@-]+)$/);
                if (m && m[1]) {
                  sshCurrentHost = m[1].trim();
                  break;
                }
              }
            }
          } catch {}
        }
        return {
          origin: String((typeof window !== 'undefined' && window.location?.origin) || '').trim(),
          title: String((typeof document !== 'undefined' && document?.title) || '').trim(),
          csrfToken: String(cfg?.csrfToken || '').trim(),
          observedCsrfToken: observedCsrf,
          sshRemote: sshRemoteKind || sshCurrentHost ? { kind: sshRemoteKind, currentHost: sshCurrentHost } : null,
          appConfig: cfg ? {
            isRemoteControl: cfg.isRemoteControl === true,
            isRemote: cfg.isRemote === true,
            isSsh: cfg.isSsh === true,
            connectionType: String(cfg.connectionType || ''),
            windowMode: String(cfg.windowMode || ''),
            sshHost: String(cfg.sshHost || ''),
            sshHostName: String(cfg.sshHostName || ''),
            sshAlias: String(cfg.sshAlias || ''),
            sshTarget: String(cfg.sshTarget || ''),
            remoteHost: String(cfg.remoteHost || ''),
            remoteAuthority: String(cfg.remoteAuthority || ''),
            remoteName: String(cfg.remoteName || ''),
          } : null,
        };
      } catch {
        return { origin: '', title: '', csrfToken: '', observedCsrfToken: '', sshRemote: null, appConfig: null };
      }
    })()`;

    const nowClassifyMs = Date.now();
    const localHubInfo =
      typeof getLocalHubPortsFn === 'function'
        ? getLocalHubPortsFn()
        : { allPorts: new Set(), httpPorts: new Set(), httpsPorts: new Set(), csrfTokens: new Set() };
    const probedByWsUrl = new Map();
    let desktopTargets = targets.filter((t) => !t.isIdeWorkbench && t.webSocketDebuggerUrl);

    await Promise.allSettled(
      desktopTargets.map(async (target) => {
        const wsUrl = String(target.webSocketDebuggerUrl || '');
        let targetOriginKey = '';
        try {
          targetOriginKey = new URL(String(target.url || '')).origin;
        } catch {
          targetOriginKey = String(target.url || '');
        }
        const cacheKey = `${wsUrl}::${targetOriginKey}::${String(target.title || '')}`;
        const cached = targetClassifyCache.get(cacheKey);
        const isPendingSshHost =
          cached?.info?.sshRemote?.kind === 'ssh' && !String(cached?.info?.sshRemote?.currentHost || '').trim();
        const hasFullInfo = Boolean(
          !isPendingSshHost &&
            (cached?.info?.csrfToken ||
              cached?.info?.observedCsrfToken ||
              cached?.info?.appConfig ||
              cached?.info?.sshRemote?.currentHost)
        );
        const cacheTtlMs = hasFullInfo ? 30000 : 3000;
        if (cached && nowClassifyMs - cached.ts < cacheTtlMs) {
          probedByWsUrl.set(wsUrl, cached.info);
          return;
        }
        try {
          const res = await evaluateOnTarget(wsUrl, classifyExpr, 1800);
          const info = res?.result?.result?.value;
          if (info && typeof info === 'object') {
            probedByWsUrl.set(wsUrl, info);
            targetClassifyCache.set(cacheKey, { ts: nowClassifyMs, info });
          }
        } catch {
          if (cached?.info) probedByWsUrl.set(wsUrl, cached.info);
        }
      })
    );

    if (targetClassifyCache.size > 64) {
      for (const [k, rec] of targetClassifyCache.entries()) {
        if (nowClassifyMs - rec.ts > 30_000) targetClassifyCache.delete(k);
      }
    }

    const verifiedHttpPass = filterVerifiedDesktopHttpTargets({
      targets,
      desktopTargets,
      probedByWsUrl,
      localHubInfo,
      allowedDynamicOrigins,
    });
    targets = verifiedHttpPass.targets;
    desktopTargets = verifiedHttpPass.desktopTargets;
    if (verifiedHttpPass.rejectedCount > 0 && !targets.length) {
      pruneStaleRemoteEndpoints(new Set());
      updateBridgeStatus(enabled ? 'no_targets' : 'disabled', {
        enabled,
        leasedBySelf,
        bundleVersion,
        prevLease: currentLease,
      });
      return { ok: true, enabled, reason: 'no_targets', injected: 0 };
    }

    // 两趟分类：第一趟确认明确归属本机的 Desktop 窗口端口，第二趟据此精准识别 SSH 远端窗口
    const confirmedLocalPorts = new Set();
    for (const target of desktopTargets) {
      const probedInfo = probedByWsUrl.get(String(target.webSocketDebuggerUrl || '')) || null;
      const firstPass = classifyWindowTargetEndpoint({
        target,
        probedInfo,
        localHubInfo,
        confirmedLocalPorts: null,
      });
      if (
        !firstPass.isRemote &&
        firstPass.originPort > 0 &&
        (localHubInfo?.allPorts?.has(firstPass.originPort) ||
          (firstPass.csrfToken && localHubInfo?.csrfTokens?.has(firstPass.csrfToken)))
      ) {
        confirmedLocalPorts.add(firstPass.originPort);
      }
    }

    const activeRemoteWsUrls = new Set();
    const activeRemoteSidecarWsUrls = new Set();
    const syncedRemoteEndpoints = new Map();
    for (const target of targets) {
      const wsUrl = String(target.webSocketDebuggerUrl || '');
      const probedInfo = probedByWsUrl.get(wsUrl) || null;
      const cls = classifyWindowTargetEndpoint({
        target,
        probedInfo,
        localHubInfo,
        confirmedLocalPorts,
      });
      if (cls.isRemote && wsUrl) {
        const ep = registerRemoteEndpoint({
          origin: cls.origin,
          baseUrl: cls.origin,
          csrfToken: cls.csrfToken,
          wsUrl,
          label: cls.hostLabel,
          stableHostKey: cls.stableHostKey,
        });
        syncedRemoteEndpoints.set(ep.id, ep);
        if (!(ep.sidecarWebviews instanceof Map)) {
          ep.sidecarWebviews = new Map();
        }
        const nowSidecarMs = Date.now();
        for (const sv of target.sidecarWebviewTargets || []) {
          if (!sv?.wsUrl) continue;
          const prevSv = ep.sidecarWebviews.get(sv.wsUrl);
          ep.sidecarWebviews.set(sv.wsUrl, {
            ...sv,
            anchored: Boolean(sv.anchored || prevSv?.anchored),
            lastSeenMs: nowSidecarMs,
          });
          activeRemoteSidecarWsUrls.add(sv.wsUrl);
        }
        target.endpointId = ep.id;
        target.isRemoteEndpoint = true;
        target.endpointLabel = ep.label;
        activeRemoteWsUrls.add(wsUrl);
      } else {
        target.endpointId = LOCAL_ENDPOINT_ID;
        target.isRemoteEndpoint = false;
        target.endpointLabel = '';
      }
    }

    if (typeof onRemoteEndpointSynced === 'function' && syncedRemoteEndpoints.size > 0) {
      for (const ep of syncedRemoteEndpoints.values()) {
        try {
          onRemoteEndpointSynced(ep);
        } catch {
          // Best-effort remote home snapshot warmup
        }
      }
    }

    if (needsAnyCdpContext || hadContextWindows) {
      const localFallbackRes = needsAnyCdpContext
        ? await resolveFallbackRulesForEndpoint(LOCAL_ENDPOINT_ID, contextWindows)
        : { verified: false, rules: {}, catalog: null };
      const localFallbackRules = localFallbackRes.rules;

      const remoteFallbackRulesById = new Map();
      const uniqueRemoteIds = new Set(
        targets
          .filter((t) => !t.isIdeWorkbench && t.isRemoteEndpoint && t.endpointId)
          .map((t) => t.endpointId)
      );
      for (const cachedKey of Array.from(cachedBackendCtxModelsByEndpoint.keys())) {
        if (cachedKey !== LOCAL_ENDPOINT_ID && !getRegisteredRemoteEndpoint(cachedKey)) {
          cachedBackendCtxModelsByEndpoint.delete(cachedKey);
        }
      }
      if (needsMainCdpContext) {
        await Promise.allSettled(
          Array.from(uniqueRemoteIds).map(async (epId) => {
            const res = await resolveFallbackRulesForEndpoint(epId, contextWindows);
            // 仅在远端未能验证模型目录时安全回退本机规则；远端已验证但返回空规则时绝不套用本机高配规则
            remoteFallbackRulesById.set(epId, res.verified ? res.rules : localFallbackRules);
          })
        );
      }

      const ctxEvalTasks = [];
      const seenCtxUrls = new Set();
      for (const target of targets) {
        if (target.isIdeWorkbench) continue;
        const wsUrl = String(target.webSocketDebuggerUrl || '').trim();
        if (!wsUrl || seenCtxUrls.has(wsUrl)) continue;
        seenCtxUrls.add(wsUrl);
        let expr;
        if (!needsAnyCdpContext) {
          expr = createContextWindowSyncExpression({}, contextWindowBootId, {}, true, null);
        } else {
          const epFallback =
            target.isRemoteEndpoint && target.endpointId
              ? remoteFallbackRulesById.get(target.endpointId) || localFallbackRules
              : localFallbackRules;
          expr = createContextWindowSyncExpression(
            contextWindows,
            contextWindowBootId,
            epFallback,
            true,
            null
          );
        }
        ctxEvalTasks.push(evaluateOnTarget(wsUrl, expr));
      }
      const ideChatExpr = !needsAnyCdpContext
        ? createContextWindowSyncExpression({}, contextWindowBootId, {}, false, null)
        : createContextWindowSyncExpression(
            contextWindows,
            contextWindowBootId,
            localFallbackRules,
            false,
            null
          );
      for (const chatUrl of collectAllChatDebuggerUrls(targets)) {
        if (!chatUrl || seenCtxUrls.has(chatUrl)) continue;
        seenCtxUrls.add(chatUrl);
        ctxEvalTasks.push(evaluateOnTarget(chatUrl, ideChatExpr));
      }
      await Promise.allSettled(ctxEvalTasks);
      hadContextWindows = needsAnyCdpContext;
    }

    const disposeExpr = `(() => {
      try {
        const existed = Boolean(${windowOverlayRef} || ${windowBridgeRef});
        ${windowOverlayRef}?.[${overlayMethods.dispose}]?.();
        delete ${windowOverlayRef};
        delete ${windowBridgeRef};
        return existed;
      } catch {
        return false;
      }
    })()`;

    async function disposeSingleTarget(wsUrl) {
      if (!wsUrl) return false;
      try {
        const res = await evaluateOnTarget(wsUrl, disposeExpr);
        return res?.result?.result?.value === true;
      } catch {
        return false;
      }
    }

    if (!enabled) {
      pruneStaleRemoteEndpoints(activeRemoteWsUrls, undefined, activeRemoteSidecarWsUrls);
      if (!hadInjectedTargets && !hadInjectedChatFrames && !forceReinject) {
        updateBridgeStatus('disabled', {
          enabled: false,
          targets: targets.length,
          leasedBySelf,
          bundleVersion,
          prevLease: currentLease,
        });
        return { ok: true, enabled: false, removed: 0 };
      }
      let removed = 0;
      const allDisposeUrls = [
        ...targets.map((t) => String(t.webSocketDebuggerUrl || '')).filter(Boolean),
        ...collectAllChatDebuggerUrls(targets),
      ];
      const disposeSettled = await Promise.allSettled(
        Array.from(new Set(allDisposeUrls), (wsUrl) => disposeSingleTarget(wsUrl))
      );
      for (const item of disposeSettled) {
        if (item.status === 'fulfilled' && item.value === true) removed += 1;
      }
      hadInjectedTargets = false;
      hadInjectedChatFrames = false;
      updateBridgeStatus('disabled', {
        enabled: false,
        targets: targets.length,
        leasedBySelf,
        bundleVersion,
        prevLease: currentLease,
      });
      return { ok: true, enabled: false, removed };
    }

    const { port, token } = await ensureBridgeServer();
    const probeExpr = `(() => {
      try {
        const ov = ${windowOverlayRef};
        const br = ${windowBridgeRef};
        const alive = Boolean(ov && typeof ov[${overlayMethods.ensureAlive}] === 'function' && ov[${overlayMethods.ensureAlive}]());
        const dockKind = String(ov?.[${overlayMethods.getDockKind}]?.() || '');
        const clientMountMode = String(ov?.[${overlayMethods.getMountMode}]?.() || '');
        const visible = Boolean(
          (window.innerWidth === undefined || Number(window.innerWidth) > 80) &&
          (window.innerHeight === undefined || Number(window.innerHeight) > 80) &&
          !(typeof document !== 'undefined' && document?.hidden === true)
        );
        const rpcBatch = Array.isArray(br?.rpcQueue) && br.rpcQueue.length > 0
          ? br.rpcQueue.splice(0, 8)
          : [];
        let routeCascadeId = '';
        if (!alive) {
          const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
          const m = String(window.location?.pathname || '').match(/^\\/c\\/([0-9a-f-]{36})(?:\\/|$)/i);
          if (m && uuidRe.test(m[1])) {
            routeCascadeId = m[1];
          } else if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
            const el =
              document.querySelector('[data-testid="conversation-view"][data-cascade-id]') ||
              document.querySelector('[data-testid^="conversation-row-"][data-selected="true"][data-cascade-id]');
            const cand = String(el?.getAttribute?.('data-cascade-id') || '').trim();
            if (uuidRe.test(cand)) routeCascadeId = cand;
          }
        }
        return {
          alive,
          dockKind,
          clientMountMode,
          visible,
          bundleVersion: String(ov?.bundleVersion || ''),
          bridgePort: Number(br?.port || 0),
          hasToken: Boolean(br?.token),
          transportMode: String(br?.transportMode || 'http'),
          endpointId: String(br?.[${windowBridgeEndpointKey}] || ${JSON.stringify(LOCAL_ENDPOINT_ID)}),
          endpointLabel: String(br?.endpointLabel || ''),
          hostRouteCascadeId: String(br?.[${windowBridgeRouteKey}] || ''),
          routeCascadeId,
          rpcBatch,
        };
      } catch {
        return { alive: false, dockKind: '', visible: true, bundleVersion: '', bridgePort: 0, hasToken: false, transportMode: 'http', endpointId: ${JSON.stringify(LOCAL_ENDPOINT_ID)}, endpointLabel: '', hostRouteCascadeId: '', routeCascadeId: '', rpcBatch: [] };
      }
    })()`;

    if (forceReinject) {
      persistedAssetCache = null;
    }
    let injected = 0;
    let aliveCount = 0;
    let relayedRpcCount = 0;
    let sawCdpTransport = false;

    async function syncSingleTarget(targetObj, { ideRouteOverride = '', isIdeChatFrame = false } = {}) {
      const wsUrl = String(targetObj?.webSocketDebuggerUrl || '').trim();
      if (!wsUrl) return { alive: false, dockKind: '', visible: false };
      let probedRouteId = '';
      const ideRouteId = String(ideRouteOverride || targetObj.ideRouteCascadeId || '').trim();
      const targetEndpointId = String(targetObj.endpointId || LOCAL_ENDPOINT_ID);
      const targetIsRemote = Boolean(targetObj.isRemoteEndpoint && targetEndpointId !== LOCAL_ENDPOINT_ID);
      const targetEndpointLabel = targetIsRemote ? String(targetObj.endpointLabel || 'SSH') : '';

      if (!forceReinject) {
        const probeRes = await evaluateOnTarget(wsUrl, probeExpr);
        const snap = probeRes?.result?.result?.value;
        probedRouteId = String(snap?.routeCascadeId || '').trim();
        if (snap && snap.alive === true) {
          const snapVerNum = Number(snap.bundleVersion) || 0;
          const curVerNum = Number(bundleVersion) || 0;
          if (snapVerNum > 0 && curVerNum > 0 && snapVerNum > curVerNum) {
            onVersionDrift?.();
            aliveCount += 1;
            return {
              alive: true,
              dockKind: String(snap.dockKind || ''),
              visible: snap.visible !== false,
            };
          }
          if (snap.bundleVersion === bundleVersion) {
            const snapEndpointId = String(snap.endpointId || LOCAL_ENDPOINT_ID);
            const snapEndpointLabel = String(snap.endpointLabel || '');
            if (
              snap.bridgePort !== port ||
              snap.hasToken !== true ||
              snapEndpointId !== targetEndpointId ||
              snapEndpointLabel !== targetEndpointLabel
            ) {
              const scopeSetExpr =
                targetIsRemote && targetEndpointLabel && !/^SSH(?::\d+)?$/i.test(targetEndpointLabel)
                  ? `try { window.__agPrismScopeKey = ${JSON.stringify(`ssh:${targetEndpointLabel}`)}; } catch {}`
                  : '';
              const rebindExpr = `(() => {
                ${scopeSetExpr}
                return ${windowOverlayRef}?.[${overlayMethods.updateBridge}]?.(${JSON.stringify({
                port,
                token,
                [WINDOW_BRIDGE_ENDPOINT_KEY]: targetEndpointId,
                isRemoteEndpoint: targetIsRemote,
                endpointLabel: targetEndpointLabel,
              })});
              })()`;
              await evaluateOnTarget(wsUrl, rebindExpr);
            }
            let effectiveDockKind = String(snap.dockKind || '');
            if (snap.clientMountMode && snap.clientMountMode !== mountMode) {
              const modeSyncExpr = `(() => {
                const overlay = ${windowOverlayRef};
                overlay?.[${overlayMethods.applyMountMode}]?.(${JSON.stringify(mountMode)});
                return String(overlay?.[${overlayMethods.getDockKind}]?.() || '');
              })()`;
              const modeRes = await evaluateOnTarget(wsUrl, modeSyncExpr);
              if (typeof modeRes?.result?.result?.value === 'string') {
                effectiveDockKind = modeRes.result.result.value;
              }
            }
            if (
              (targetObj.isIdeWorkbench || isIdeChatFrame) &&
              ideRouteId &&
              String(snap.hostRouteCascadeId || '') !== ideRouteId
            ) {
              const routeSyncExpr = `(() => {
                const bridge = ${windowBridgeRef};
                if (bridge) bridge[${windowBridgeRouteKey}] = ${JSON.stringify(ideRouteId)};
                ${windowOverlayRef}?.[${overlayMethods.syncHostRoute}]?.();
              })()`;
              await evaluateOnTarget(wsUrl, routeSyncExpr);
            }
            aliveCount += 1;
            if (isIdeChatFrame) {
              hadInjectedChatFrames = true;
            } else {
              hadInjectedTargets = true;
            }
            if (snap.transportMode === 'cdp') {
              sawCdpTransport = true;
            }
            if (Array.isArray(snap.rpcBatch) && snap.rpcBatch.length > 0) {
              sawCdpTransport = true;
              const rpcResults = await executeRpcBatch(snap.rpcBatch, targetEndpointId);
              relayedRpcCount += rpcResults.length;
              const deliverExpr = `${windowOverlayRef}?.[${overlayMethods.deliverRpc}]?.(${JSON.stringify(rpcResults)})`;
              await evaluateOnTarget(wsUrl, deliverExpr);
            }
            return {
              alive: true,
              dockKind: effectiveDockKind,
              visible: snap.visible !== false,
            };
          }
        }
      }

      const INITIAL_TELEMETRY_BUDGET_MS = 250;
      const routeMatch = String(targetObj.url || '').match(/\/c\/([a-f0-9-]{36})(?:[/?#]|$)/i);
      const targetConvId = routeMatch ? routeMatch[1] : ideRouteId || probedRouteId;

      const prefetchInitialTelemetry = () => {
        let budgetTimer = null;
        const apiPromise = Promise.resolve()
          .then(() =>
            invokeApiHandler(
              '/api/telemetry',
              'GET',
              {
                conversationId: targetConvId,
                range: 'today',
                stepDetails: 'display',
                stepRevision: '',
              },
              targetEndpointId
            )
          )
          .then((initOut) => {
            if (Number(initOut?.status || 200) === 200 && initOut?.body) {
              return JSON.parse(initOut.body);
            }
            return null;
          })
          .catch(() => null);
        const timeoutPromise = new Promise((resolve) => {
          budgetTimer = setTimeout(() => resolve(null), INITIAL_TELEMETRY_BUDGET_MS);
          budgetTimer.unref?.();
        });
        return Promise.race([apiPromise, timeoutPromise]).finally(() => {
          if (budgetTimer) {
            clearTimeout(budgetTimer);
            budgetTimer = null;
          }
        });
      };

      const [loadedAssets, initialTelemetry] = await Promise.all([
        getBridgeAssets(bundleVersion),
        prefetchInitialTelemetry(),
      ]);

      const bridgeConfigJson = JSON.stringify({
        port,
        token,
        bundleVersion,
        platform: String(platform || ''),
        mountMode,
        [WINDOW_BRIDGE_ENDPOINT_KEY]: targetEndpointId,
        isRemoteEndpoint: targetIsRemote,
        endpointLabel: targetEndpointLabel,
        [WINDOW_BRIDGE_ROUTE_KEY]: ideRouteId || '',
        isIdeChatFrame: Boolean(isIdeChatFrame),
        stylesCss: loadedAssets.stylesCss,
        initialTelemetry,
      });
      const initialScopeExpr =
        targetIsRemote && targetEndpointLabel && !/^SSH(?::\d+)?$/i.test(targetEndpointLabel)
          ? `window.__agPrismScopeKey = ${JSON.stringify(`ssh:${targetEndpointLabel}`)};`
          : '';
      const injectionScript = `(() => {
        ${windowBridgeRef} = ${bridgeConfigJson};
        ${initialScopeExpr}
      })();
      ${loadedAssets.appJs}
      (() => {
        const ov = ${windowOverlayRef};
        const alive = Boolean(ov?.[${overlayMethods.ensureAlive}]?.());
        const visible = Boolean(
          (window.innerWidth === undefined || Number(window.innerWidth) > 80) &&
          (window.innerHeight === undefined || Number(window.innerHeight) > 80) &&
          !(typeof document !== 'undefined' && document?.hidden === true)
        );
        return { alive, dockKind: String(ov?.[${overlayMethods.getDockKind}]?.() || ''), visible };
      })();`;

      const evalRes = await evaluateOnTarget(wsUrl, injectionScript);
      const evalVal = evalRes?.result?.result?.value;
      const isInjectedAlive =
        Boolean(evalRes && !evalRes.error && !evalRes.result?.exceptionDetails) &&
        (evalVal === true || evalVal?.alive === true);
      if (isInjectedAlive) {
        injected += 1;
        aliveCount += 1;
        if (isIdeChatFrame) {
          hadInjectedChatFrames = true;
        } else {
          hadInjectedTargets = true;
        }
        return {
          alive: true,
          dockKind: typeof evalVal === 'object' && evalVal ? String(evalVal.dockKind || '') : '',
          visible: typeof evalVal === 'object' && evalVal ? evalVal.visible !== false : true,
        };
      }
      return { alive: false, dockKind: '', visible: false };
    }

    if (mountMode !== 'composer' && (hadInjectedChatFrames || forceReinject)) {
      await Promise.allSettled(
        Array.from(new Set(collectAllChatDebuggerUrls(targets)), (chatWsUrl) => disposeSingleTarget(chatWsUrl))
      );
      hadInjectedChatFrames = false;
    }

    await Promise.allSettled(
      targets.map(async (target) => {
        try {
          if (mountMode === 'composer' && target.isIdeWorkbench) {
            const chatList = Array.isArray(target.ideChatTargets) ? target.ideChatTargets : [];
            const validChatTargets = chatList.filter((ct) => Boolean(ct?.webSocketDebuggerUrl));
            let chatComposerActive = false;
            if (validChatTargets.length > 0) {
              const chatResults = await Promise.allSettled(
                validChatTargets.map((chatTarget) =>
                  syncSingleTarget(chatTarget, {
                    ideRouteOverride: chatTarget.cascadeId || target.ideRouteCascadeId,
                    isIdeChatFrame: true,
                  })
                )
              );
              for (const res of chatResults) {
                if (
                  res.status === 'fulfilled' &&
                  res.value?.alive &&
                  res.value?.visible &&
                  res.value?.dockKind === 'composer'
                ) {
                  chatComposerActive = true;
                }
              }
            }
            if (chatComposerActive) {
              await disposeSingleTarget(target.webSocketDebuggerUrl);
            } else {
              await syncSingleTarget(target);
            }
            return;
          }

          const syncOutcome = await syncSingleTarget(target);
          target._lastSyncAlive = Boolean(syncOutcome?.alive);
        } catch {
          // 单个窗口注入异常不阻断其他窗口
        }
      })
    );

    const nowAutoCloseMs = Date.now();
    const activeDesktopWsUrls = new Set();
    for (const t of targets) {
      if (t && !t.isIdeWorkbench && t.webSocketDebuggerUrl) {
        const wsKey = String(t.webSocketDebuggerUrl);
        activeDesktopWsUrls.add(wsKey);
        if (!seenDesktopTargetFirstSeenMs.has(wsKey)) {
          seenDesktopTargetFirstSeenMs.set(wsKey, nowAutoCloseMs);
        }
      }
    }
    for (const wsKey of Array.from(seenDesktopTargetFirstSeenMs.keys())) {
      if (!activeDesktopWsUrls.has(wsKey)) {
        seenDesktopTargetFirstSeenMs.delete(wsKey);
      }
    }
    for (const wsKey of Array.from(autoCloseStateByLocalWsUrl.keys())) {
      if (!activeDesktopWsUrls.has(wsKey)) {
        autoCloseStateByLocalWsUrl.delete(wsKey);
      }
    }

    const remoteAutoCloseEnabled = Array.from(syncedRemoteEndpoints.values()).some(
      (ep) => ep?.remoteSidecarSettings?.autoCloseLocalWindowOnSsh === true
    );
    const autoCloseEnabled =
      curSettings.autoCloseLocalWindowOnSsh === true || remoteAutoCloseEnabled;
    if (autoCloseEnabled && !lastAutoCloseEnabled) {
      autoCloseStateByLocalWsUrl.clear();
    }
    lastAutoCloseEnabled = autoCloseEnabled;

    if (autoCloseEnabled) {
      const aliveRemoteDesktopTargets = targets.filter(
        (t) => t && !t.isIdeWorkbench && t.isRemoteEndpoint && t._lastSyncAlive
      );
      const localDesktopTargets = targets.filter(
        (t) => t && !t.isIdeWorkbench && !t.isRemoteEndpoint && t.webSocketDebuggerUrl
      );
      if (aliveRemoteDesktopTargets.length > 0 && localDesktopTargets.length > 0) {
        const earliestRemoteFirstSeenMs = Math.min(
          ...aliveRemoteDesktopTargets.map(
            (t) => seenDesktopTargetFirstSeenMs.get(String(t.webSocketDebuggerUrl)) || nowAutoCloseMs
          )
        );
        const checkExpr = buildSafeLocalWindowAutoCloseCheckExpression();
        const closeExpr = `(async () => {
          try {
            if (typeof window !== 'undefined' && typeof window.electronNative?.close === 'function') {
              await Promise.race([
                Promise.resolve(window.electronNative.close()),
                new Promise((resolve) => setTimeout(resolve, 750)),
              ]);
              return { ok: true, via: 'electronNative' };
            }
            if (typeof window !== 'undefined' && typeof window.close === 'function') {
              window.close();
              return { ok: true, via: 'window.close' };
            }
          } catch {}
          return { ok: false };
        })()`;
        for (const localTarget of localDesktopTargets) {
          const localWsUrl = String(localTarget.webSocketDebuggerUrl);
          const localFirstSeenMs =
            seenDesktopTargetFirstSeenMs.get(localWsUrl) || nowAutoCloseMs;
          let st = autoCloseStateByLocalWsUrl.get(localWsUrl);
          if (!st) {
            st = { attempts: 0, lastAttemptAtMs: 0, done: false };
            autoCloseStateByLocalWsUrl.set(localWsUrl, st);
          }
          if (st.done || st.attempts >= AUTO_CLOSE_MAX_ATTEMPTS) continue;
          if (localFirstSeenMs > earliestRemoteFirstSeenMs + STARTUP_LOCAL_AFTER_SSH_GRACE_MS) {
            st.done = true;
            continue;
          }
          if (st.lastAttemptAtMs > 0 && nowAutoCloseMs - st.lastAttemptAtMs < AUTO_CLOSE_RETRY_INTERVAL_MS) {
            continue;
          }
          try {
            const evalFn = typeof evaluateOnTargetFn === 'function' ? evaluateOnTargetFn : evaluateOnTarget;
            const checkRes = await evalFn(localWsUrl, checkExpr, 1500);
            const checkVal = checkRes?.result?.result?.value;
            if (checkVal?.safe !== true) {
              continue;
            }
            st.attempts += 1;
            st.lastAttemptAtMs = Date.now();
            let closedAttempted = false;
            try {
              const closeRes = await evalFn(localWsUrl, closeExpr, 1500);
              closedAttempted = Boolean(closeRes?.result?.result?.value?.ok);
            } catch {
              // Closing the window tears down the CDP WebSocket, which is expected on success
              closedAttempted = true;
            }
            if (!closedAttempted || st.attempts >= 2) {
              await closeDevToolsTargetViaHttp(localWsUrl, String(localTarget.id || ''), 1500);
            }
          } catch {
            // 忽略自动关闭本地待机窗口的瞬态失败
          }
        }
      }
    }

    pruneStaleRemoteEndpoints(activeRemoteWsUrls, undefined, activeRemoteSidecarWsUrls);
    cdpFallbackActive = sawCdpTransport;
    updateBridgeStatus(aliveCount > 0 ? 'active' : 'no_targets', {
      enabled: true,
      aliveCount,
      targets: targets.length,
      leasedBySelf,
      bundleVersion,
      prevLease: currentLease,
    });
    return {
      ok: true,
      enabled: true,
      port,
      targets: targets.length,
      injected,
      aliveCount,
      relayedRpcCount,
    };
  }

  async function invokeRemoteWindowRpc(endpoint, method, body, timeoutMs = 5000) {
    const wsUrls = getRemoteEndpointTargetWsUrls(endpoint);
    if (wsUrls.length === 0) {
      throw new Error(`No live CDP target for remote endpoint ${endpoint?.id || ''}`);
    }
    const expr = buildWindowRemoteRpcExpression(method, body, timeoutMs);
    const evalTimeoutMs = Math.max(cdpTimeoutMs, (Number(timeoutMs) || 5000) + 1500);
    let lastError = null;
    for (const wsUrl of wsUrls) {
      try {
        const res = await evaluateOnTarget(wsUrl, expr, evalTimeoutMs);
        if (res?.error || res?.result?.exceptionDetails) {
          lastError = new Error(
            res?.error?.message ||
              res?.result?.exceptionDetails?.text ||
              'CDP remote RPC evaluation exception'
          );
          continue;
        }
        const val = res?.result?.result?.value;
        if (val && val.ok === true) {
          return val.data ?? {};
        }
        lastError = new Error(val?.error || `Remote window RPC ${method} failed (${val?.status || 0})`);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error(`Remote window RPC ${method} failed`);
  }

  async function invokeRemoteSidecarHomeSnapshot(endpoint, params = {}, timeoutMs = 12000) {
    const candidates = getRemoteEndpointSidecarWebviews(endpoint);
    const mainWsUrls = getRemoteEndpointTargetWsUrls(endpoint);
    if (candidates.length === 0 && mainWsUrls.length === 0) {
      return null;
    }
    let effectiveLocalHost = String(localHostname || '').trim();
    if (!effectiveLocalHost) {
      effectiveLocalHost = await loadNodeDeps()
        .then((d) => String(d.os?.hostname?.() || '').trim())
        .catch(() => '');
    }
    const evalFn = typeof evaluateOnTargetFn === 'function' ? evaluateOnTargetFn : evaluateOnTarget;
    const totalBudgetMs = Math.max(2000, Number(timeoutMs) || 12000);
    const deadlineMs = Date.now() + totalBudgetMs;
    const remainingAttemptMs = () => Math.max(0, deadlineMs - Date.now());
    const registeredRemoteCount = listRegisteredRemoteEndpoints().length;

    const trySidecarCandidate = async (cand, attemptTimeoutMs) => {
      const safeAttemptMs = Math.max(1000, Math.min(totalBudgetMs, attemptTimeoutMs));
      const expr = buildWindowSidecarHomeSnapshotExpression({ ...params, timeoutMs: safeAttemptMs });
      const evalTimeoutMs = Math.max(cdpTimeoutMs, safeAttemptMs + 1500);
      try {
        const res = await evalFn(cand.wsUrl, expr, evalTimeoutMs);
        if (res?.error || res?.result?.exceptionDetails) {
          return null;
        }
        const val = res?.result?.result?.value;
        if (val && val.ok === true && val.data && val.data.ok === true && val.data.rollup) {
          if (
            !cand.anchored &&
            !shouldAcceptUnanchoredSidecarSnapshot(
              val.data,
              endpoint,
              effectiveLocalHost,
              registeredRemoteCount
            )
          ) {
            return null;
          }
          return val.data;
        }
      } catch {
        // 单个 Sidecar Webview 调用失败时继续尝试下一个候选
      }
      return null;
    };

    const anchoredCandidates = candidates.filter((c) => c.anchored);
    const unanchoredCandidates = candidates.filter((c) => !c.anchored);

    // Tier 1: Anchored CDP sidecar webview targets
    for (const cand of anchoredCandidates) {
      const remMs = remainingAttemptMs();
      if (remMs < 600) break;
      const data = await trySidecarCandidate(cand, remMs);
      if (data) return data;
    }

    // Tier 2: Main window postMessage -> embedded plugin:// sidecar iframe
    if (mainWsUrls.length > 0 && remainingAttemptMs() >= 600) {
      const localHostLower = effectiveLocalHost.toLowerCase();
      for (const wsUrl of mainWsUrls) {
        const remMs = remainingAttemptMs();
        if (remMs < 600) break;
        const safeAttemptMs = Math.max(1000, Math.min(totalBudgetMs, remMs));
        const pmExpr = buildWindowPostMessageSidecarHomeSnapshotExpression({
          ...params,
          timeoutMs: safeAttemptMs,
        });
        const evalTimeoutMs = Math.max(cdpTimeoutMs, safeAttemptMs + 1500);
        try {
          const res = await evalFn(wsUrl, pmExpr, evalTimeoutMs);
          if (res?.error || res?.result?.exceptionDetails) {
            continue;
          }
          const val = res?.result?.result?.value;
          if (val && val.ok === true && val.data && val.data.ok === true && val.data.rollup) {
            const snapHost = String(val.data?.hostMeta?.hostname || '').trim().toLowerCase();
            const isExplicitNonHeadlessLocal =
              val.data?.hostMeta?.isHeadlessRemote === false &&
              Boolean(localHostLower) &&
              Boolean(snapHost) &&
              snapHost === localHostLower;
            if (isExplicitNonHeadlessLocal) {
              continue;
            }
            return val.data;
          }
        } catch {
          // Continue to next main window target
        }
      }
    }

    // Tier 2.5: Direct plugin:// fetch from SSH main window (works even when sidecar sidebar is closed at startup)
    if (mainWsUrls.length > 0 && remainingAttemptMs() >= 600) {
      const localHostLower = effectiveLocalHost.toLowerCase();
      for (const wsUrl of mainWsUrls) {
        const remMs = remainingAttemptMs();
        if (remMs < 600) break;
        const safeAttemptMs = Math.max(1000, Math.min(totalBudgetMs, remMs));
        const directExpr = buildWindowDirectPluginSidecarHomeSnapshotExpression({
          ...params,
          timeoutMs: safeAttemptMs,
        });
        const evalTimeoutMs = Math.max(cdpTimeoutMs, safeAttemptMs + 1500);
        try {
          const res = await evalFn(wsUrl, directExpr, evalTimeoutMs);
          if (res?.error || res?.result?.exceptionDetails) {
            continue;
          }
          const val = res?.result?.result?.value;
          if (val && val.ok === true && val.data && val.data.ok === true && val.data.rollup) {
            const snapHost = String(val.data?.hostMeta?.hostname || '').trim().toLowerCase();
            const isExplicitNonHeadlessLocal =
              val.data?.hostMeta?.isHeadlessRemote === false &&
              Boolean(localHostLower) &&
              Boolean(snapHost) &&
              snapHost === localHostLower;
            if (isExplicitNonHeadlessLocal) {
              continue;
            }
            return val.data;
          }
        } catch {
          // Continue to next main window target
        }
      }
    }

    // Tier 3: Unanchored CDP sidecar webview targets
    for (const cand of unanchoredCandidates) {
      const remMs = remainingAttemptMs();
      if (remMs < 600) break;
      const data = await trySidecarCandidate(cand, remMs);
      if (data) return data;
    }

    return null;
  }

  if (bindRemoteRpcInvoker) {
    setRemoteWindowRpcInvoker(invokeRemoteWindowRpc);
    setRemoteSidecarHomeSnapshotInvoker(invokeRemoteSidecarHomeSnapshot);
  }

  function syncAllWindows(opts = {}) {
    const timedRun = (runOpts) => {
      const perfT0 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      return runSyncInternal(runOpts).finally(() => {
        const perfNow = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
        recordBackendPerfSpan('bridge.syncAllWindows', Math.max(0, perfNow - perfT0));
      });
    };
    if (syncInFlight) {
      return syncInFlight.then(() => timedRun(opts));
    }
    syncInFlight = timedRun(opts).finally(() => {
      syncInFlight = null;
    });
    return syncInFlight;
  }

  function scheduleNextPoll() {
    if (stopped) return;
    if (pollTimer) clearTimeout(pollTimer);
    const delayMs = cdpFallbackActive ? fastPollIntervalMs : pollIntervalMs;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      syncAllWindows()
        .catch(() => {})
        .finally(() => {
          scheduleNextPoll();
        });
    }, delayMs);
    pollTimer.unref?.();
  }

  function start() {
    stopped = false;
    contextWindowBootId = `${process.pid}:${Date.now()}`;
    if (leaseFilePath) {
      touchSelfPeerInLease({ force: true });
    }
    if (bindRemoteRpcInvoker) {
      setRemoteWindowRpcInvoker(invokeRemoteWindowRpc);
      setRemoteSidecarHomeSnapshotInvoker(invokeRemoteSidecarHomeSnapshot);
    }
    if (initialTimer) clearTimeout(initialTimer);
    if (pollTimer) clearTimeout(pollTimer);

    if (leaseFilePath) {
      const curSettings = getSettingsFn() || {};
      const mountMode = normalizeWindowMountMode(
        curSettings.windowMountMode,
        curSettings.enableWindowOverlay
      );
      if (curSettings.enableWindowOverlay !== false && mountMode !== 'sidebar') {
        ensureBridgeServer().catch(() => {});
      }
    }

    initialTimer = setTimeout(() => {
      initialTimer = null;
      syncAllWindows()
        .catch(() => {})
        .finally(() => {
          scheduleNextPoll();
        });
    }, 0);
    initialTimer.unref?.();
  }

  async function stop({ disposeWindows = false } = {}) {
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    let shouldDisposeWindows = Boolean(
      disposeWindows && (hadInjectedTargets || hadInjectedChatFrames || hadContextWindows)
    );
    let leaseReleasedInStop = false;
    if (leaseFilePath) {
      const currentLease = loadJson(leaseFilePath, null);
      const leasePid = Number(currentLease?.pid || 0);
      if (hasOtherLiveUsageMonitorHost(currentLease)) {
        shouldDisposeWindows = false;
      }
      if (currentLease && typeof currentLease === 'object') {
        const isSelfLeader = leasePid === process.pid;
        const hadSelfPeer = Boolean(currentLease?.peers?.[String(process.pid)]);
        if (isSelfLeader || hadSelfPeer) {
          try {
            saveLeaseWithPeers(
              isSelfLeader ? { ...currentLease, pid: 0, updatedAtMs: 0 } : currentLease,
              { includeSelf: false, baseLease: currentLease }
            );
            leaseReleasedInStop = true;
          } catch {
            // Ignore lease release write errors
          }
        }
      }
    }
    if (shouldDisposeWindows) {
      const prevStopped = stopped;
      stopped = false;
      try {
        const cdpPorts = findActiveDevToolsPorts();
        if (cdpPorts.length) {
          const { targets } = await collectAllMainWindowTargets(cdpPorts).catch(() => ({
            targets: [],
          }));
          const disposeExpr = `(() => {
            try {
              ${windowContextWindowsRef}?.dispose?.();
              ${windowOverlayRef}?.[${overlayMethods.dispose}]?.();
              delete ${windowOverlayRef};
              delete ${windowBridgeRef};
              return true;
            } catch {
              return false;
            }
          })()`;
          const allUrls = [
            ...targets.map((t) => String(t.webSocketDebuggerUrl || '')).filter(Boolean),
            ...collectAllChatDebuggerUrls(targets),
          ];
          await Promise.allSettled(
            Array.from(new Set(allUrls), (wsUrl) => evaluateOnTarget(wsUrl, disposeExpr).catch(() => {}))
          );
        }
      } finally {
        stopped = prevStopped;
      }
    }
    stopped = true;
    hadInjectedTargets = false;
    hadInjectedChatFrames = false;
    hadContextWindows = false;
    if (bindRemoteRpcInvoker) {
      setRemoteWindowRpcInvoker(null);
      setRemoteSidecarHomeSnapshotInvoker(null);
    }
    if (server) {
      const srv = server;
      server = null;
      bridgePort = 0;
      await new Promise((resolve) => srv.close(() => resolve()));
    }
  }

  function notifySettingChanged(enabled) {
    if (!enabled) {
      hadInjectedTargets = true;
      hadInjectedChatFrames = true;
    } else {
      hadInjectedChatFrames = true;
    }
    return syncAllWindows({ forceReinject: false }).catch(() => ({ ok: false }));
  }

  function notifyContextWindowsChanged() {
    return syncAllWindows({ forceReinject: false }).catch(() => ({ ok: false }));
  }

  return {
    ensureBridgeServer,
    syncAllWindows,
    invokeRemoteWindowRpc,
    invokeRemoteSidecarHomeSnapshot,
    notifySettingChanged,
    notifyContextWindowsChanged,
    start,
    stop,
    getBridgeInfo: () => ({ port: bridgePort, token: bridgeToken, running: Boolean(server) }),
    getBridgeStatus: () => ({ ...lastBridgeStatus }),
  };
}

let defaultBridgeController = null;

/**
 * 读取进程级默认双栖桥接器的最新同步健康度快照（供 `/api/telemetry` 与偏好设置面板诊断使用）。
 */
export function getDefaultWindowBridgeStatus() {
  if (!defaultBridgeController) {
    return {
      state: 'pending',
      enabled: true,
      aliveCount: 0,
      targets: 0,
      argvUpdatedThisBoot: false,
      argvConfigured: false,
      launcherConfigured: false,
      hasReadOnlyShortcuts: false,
      canRelaunch: false,
      updatedAtMs: 0,
    };
  }
  return defaultBridgeController.getBridgeStatus();
}

/**
 * 启动进程级默认的双栖窗口桥接控制器（幂等）。
 *
 * @param {Parameters<typeof createWindowBridgeController>[0]} options
 */
export function startDefaultWindowBridge(options) {
  if (!defaultBridgeController) {
    defaultBridgeController = createWindowBridgeController({
      leaseFilePath: join(DATA_DIR, 'window-bridge-lease.json'),
      bindRemoteRpcInvoker: true,
      ...options,
    });
    defaultBridgeController.start();
  }
  return defaultBridgeController;
}

/**
 * 在用户保存设置切换 `enableWindowOverlay` 时立即同步所有打开的主窗口挂载状态。
 *
 * @param {boolean} enabled
 */
export function notifyWindowOverlaySetting(enabled) {
  if (!defaultBridgeController) return Promise.resolve({ ok: false });
  return defaultBridgeController.notifySettingChanged(enabled);
}

export function notifyModelContextWindowsChanged() {
  if (!defaultBridgeController) return Promise.resolve({ ok: false });
  return defaultBridgeController.notifyContextWindowsChanged();
}
