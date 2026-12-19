/**
 * @fileoverview Sidecar Webview 与主窗口双栖桥接共享的 API 路由分发与运行时引导层。
 *
 * 与 `sidecar_sdk` 完全解耦，使同一套遥测聚合、偏好持久化、云端目录同步与自更新逻辑可同时服务于：
 * 1. Antigravity 2.0 客户端右侧辅助栏 (`main.mjs` -> `SidecarApp`)；
 * 2. Antigravity IDE / 2.0 后台守护桥接进程 (`mcp-entry.mjs` -> `bridge-daemon.mjs`)。
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  evaluatePromptCacheStatus,
  formatPromptCacheContextSummary,
  formatPromptCacheCountdown,
} from '../shared/telemetry-display-rules.mjs';
import { BRIDGE_API_ROUTE_DEFS, LOCAL_ENDPOINT_ID } from '../shared/window-bridge-protocol.mjs';
import { handleAccountCredentialAction } from './account-switch.mjs';
import {
  clearRemoteEndpointCaches,
  getEndpointCacheStore,
  resolveEndpointContext,
  trackEndpointRequestEnd,
  trackEndpointRequestStart,
} from './endpoint-registry.mjs';
import { isLocalHostRequest, readLocalAsync } from './http-helpers.mjs';
import { revealLocalExportFile, writeLocalExportFile } from './file-exporter.mjs';
import { clearScannerRuntimeMemos } from './local-scanner.mjs';
import { createPrismCdpHost } from './prism-cdp-host.mjs';
import {
  SETTINGS_FILE,
  clearRuntimeCaches,
  cloudSyncState,
  computeRuntimeCodeVersion,
  createDefaultSettingsObject,
  inFlightRequests,
  isPlainObject,
  loadSettings,
  lsRuntimeEndpoint,
  normalizeFullSettings,
  normalizeModelDisplayMode,
  normalizeModernUi,
  normalizePluginUpdateMode,
  normalizeWindowMountMode,
  saveJson,
} from './config.mjs';
import {
  getContextWindowModels,
  getContextWindowGroups,
  isContextWindowSettingId,
  isContextWindowOption,
  resolveContextWindowOption,
} from './context-windows.mjs';
import { ensureLsEndpointDiscovered } from './ls-discovery.mjs';
import { callLsRpc, getContextModelCatalog } from './ls-rpc.mjs';
import {
  performPluginUpdate,
  scheduleSidecarRestart,
  setSidecarRestartHandler,
  syncCloudCatalog,
} from './plugin-updater.mjs';
import { getCloudStatus } from './pricing-catalog.mjs';
import {
  ingestPerfTelemetrySnapshot,
  readPerfTelemetryStore,
  recordBackendPerfSpan,
} from './perf-telemetry-store.mjs';
import {
  buildTelemetryPayload,
  clearTelemetryBuilderMemo,
  getLatestEfficiencyContext,
} from './telemetry-builder.mjs';
import {
  ensureDesktopLaunchEntriesConfigured,
  triggerDesktopHostRelaunch,
} from './desktop-launcher-config.mjs';
import {
  ensureIdeRemoteDebuggingArgv,
  notifyModelContextWindowsChanged,
  notifyWindowOverlaySetting,
  resolveDevToolsPortCandidates,
  startDefaultWindowBridge,
} from './window-bridge.mjs';
import { getQuotaReservationLogSnapshot } from './quota-reservation.mjs';
import { getQuotaLedgerSize } from './quota-ledger.mjs';
import {
  buildQuotaEfficiencyPayload,
  normalizeConversationIdsList,
  normalizeProjectKeysList,
} from './quota-efficiency.mjs';
import { getSessionMigrationCatalog, migrateSessions } from './session-migrator.mjs';
import {
  ensureCliStatusLineConfigured,
  getCliStatusLineRuntimeStatus,
} from './cli-statusline-config.mjs';
import { mapPrismPatchToSettingsPatch } from '../shared/settings-normalization.mjs';
import { buildPrismHomeSnapshot, warmRemoteSidecarHomeSnapshot } from './prism-home-adapter.mjs';

export const bootBundleVersion = computeRuntimeCodeVersion();

let standalonePortListener = null;
let prismSettingsSyncListener = null;
let prismWallpaperHandler = null;
let prismOmniStatusProvider = null;

export function setStandalonePortListener(listener) {
  standalonePortListener = typeof listener === 'function' ? listener : null;
}

export function setPrismBridgeHooks({
  onSettingsChanged = null,
  onWallpaperAction = null,
  getOmniStatus = null,
} = {}) {
  if (onSettingsChanged !== undefined) {
    prismSettingsSyncListener = typeof onSettingsChanged === 'function' ? onSettingsChanged : null;
  }
  if (onWallpaperAction !== undefined) {
    prismWallpaperHandler = typeof onWallpaperAction === 'function' ? onWallpaperAction : null;
  }
  if (getOmniStatus !== undefined) {
    prismOmniStatusProvider = typeof getOmniStatus === 'function' ? getOmniStatus : null;
  }
}

export { isLocalHostRequest, readLocalAsync };

const MAX_SAFE_DATE_MS = 8_640_000_000_000_000;

function sanitizePositiveFiniteMs(val) {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 && num <= MAX_SAFE_DATE_MS ? Math.floor(num) : 0;
}

function projectDisplayStep(st) {
  const {
    stepIndex, createdAtMs, isCompactionStep, isImageGenStep, modelKey, modelShort, modelLabel,
    modelUpstream, responseModel, modelSource, tokPerSec, streamTokPerSec, ttftSec, totalDurationSec,
    nativeStreamSec, thinkingDurationSec, hasToolCalls, selectedSpeedReason, streamSpeedReason,
    streamBufferedHint, anomaly, anomalySig,
    safetyReview, safetyReviewSig,
    contextTokens, inputTokens, cacheReadTokens,
    outputTokens, thinkingTokens, responseTokens, cacheHitPct, costUsd, inCostUsd,
    cacheCostUsd, outCostUsd, agentId, agentCascadeId, agentKind, agentOrdinal,
    agentCustomRole, agentLabel, agentBadge, agentRole, agentIndex, isSubagent,
    isSideQuestion, sideIndex, orchestratorRole, hasVisibleText, turnIndex, isTurnStart, isLatestTurn, turnPrompt,
    turnPromptClean, turnHasMedia, turnMediaOnly, rootTurnIndex, isRootTurnStart,
    isRootLatestTurn, rootTurnPrompt, rootTurnPromptClean, rootTurnHasMedia,
    rootTurnMediaOnly,
  } = st;
  return {
    stepIndex, createdAtMs, isCompactionStep, isImageGenStep, modelKey, modelShort, modelLabel,
    modelUpstream, responseModel, modelSource, tokPerSec, streamTokPerSec, ttftSec, totalDurationSec,
    nativeStreamSec, thinkingDurationSec, hasToolCalls, selectedSpeedReason, streamSpeedReason,
    ...(streamBufferedHint ? { streamBufferedHint: true } : {}),
    ...(anomaly ? { anomaly, anomalySig } : {}),
    ...(safetyReview ? { safetyReview, safetyReviewSig } : {}),
    contextTokens, inputTokens, cacheReadTokens,
    outputTokens, thinkingTokens, responseTokens, cacheHitPct, costUsd, inCostUsd,
    cacheCostUsd, outCostUsd, agentId, agentCascadeId, agentKind, agentOrdinal,
    agentCustomRole, agentLabel, agentBadge, agentRole, agentIndex, isSubagent,
    isSideQuestion, sideIndex, orchestratorRole, hasVisibleText, turnIndex, isTurnStart, isLatestTurn, turnPrompt,
    turnPromptClean, turnHasMedia, turnMediaOnly, rootTurnIndex, isRootTurnStart,
    isRootLatestTurn, rootTurnPrompt, rootTurnPromptClean, rootTurnHasMedia,
    rootTurnMediaOnly,
  };
}

const MAX_DISPLAY_STEP_CACHE_ENTRIES = 16;
const displayStepsCache = new Map();
const displayStepFields = Object.keys(
  projectDisplayStep({
    anomaly: true,
    anomalySig: '',
    safetyReview: true,
    safetyReviewSig: '',
  })
).filter((k) => k !== 'anomaly' && k !== 'safetyReview');

function buildEndpointErrorResponse(epCtx) {
  return {
    status: Number(epCtx?.status || 400),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({
      error: epCtx?.error || 'Invalid endpointId',
      ...(epCtx?.retryable ? { retryable: true } : {}),
    }),
  };
}

function resolveActionEndpoint(data, opts) {
  const rawId =
    opts && opts.endpointId !== undefined
      ? opts.endpointId
      : isPlainObject(data) && data.endpointId !== undefined
        ? data.endpointId
        : undefined;
  return resolveEndpointContext(rawId);
}

function stripEndpointField(data) {
  if (!isPlainObject(data) || !Object.prototype.hasOwnProperty.call(data, 'endpointId')) {
    return data;
  }
  const { endpointId: _ignored, ...rest } = data;
  return rest;
}

function haveSameDisplaySteps(previous, current) {
  if (!previous || !current) return previous === current;
  if (previous.length !== current.length) return false;
  for (let i = 0; i < current.length; i++) {
    const before = previous[i];
    const after = current[i];
    for (const key of displayStepFields) {
      if (before[key] !== after[key]) return false;
    }
  }
  return true;
}

const MAX_SLIM_SPARKLINE_STEPS = 64;

function projectSparklineStep(st) {
  if (!st || typeof st !== 'object') return null;
  const out = {};
  let hasMetric = false;
  const tokPerSec = Number(st.tokPerSec);
  if (Number.isFinite(tokPerSec) && tokPerSec > 0) { out.tokPerSec = tokPerSec; hasMetric = true; }
  const streamTokPerSec = Number(st.streamTokPerSec);
  if (Number.isFinite(streamTokPerSec) && streamTokPerSec > 0) { out.streamTokPerSec = streamTokPerSec; hasMetric = true; }
  if (st.ttftSec != null) {
    const ttftSec = Number(st.ttftSec);
    if (Number.isFinite(ttftSec) && ttftSec >= 0) { out.ttftSec = ttftSec; hasMetric = true; }
  }
  if (st.costUsd != null) {
    const costUsd = Number(st.costUsd);
    if (Number.isFinite(costUsd) && costUsd >= 0) { out.costUsd = costUsd; hasMetric = true; }
  }
  if (st.cacheHitPct != null) {
    const cacheHitPct = Number(st.cacheHitPct);
    if (Number.isFinite(cacheHitPct) && cacheHitPct >= 0) { out.cacheHitPct = cacheHitPct; hasMetric = true; }
  }
  const contextTokens = Number(st.contextTokens);
  if (Number.isFinite(contextTokens) && contextTokens > 0) { out.contextTokens = contextTokens; hasMetric = true; }
  const inputTokens = Number(st.inputTokens);
  if (Number.isFinite(inputTokens) && inputTokens > 0) { out.inputTokens = inputTokens; hasMetric = true; }
  const cacheReadTokens = Number(st.cacheReadTokens);
  if (Number.isFinite(cacheReadTokens) && cacheReadTokens > 0) { out.cacheReadTokens = cacheReadTokens; hasMetric = true; }
  const outputTokens = Number(st.outputTokens);
  if (Number.isFinite(outputTokens) && outputTokens > 0) { out.outputTokens = outputTokens; hasMetric = true; }
  return hasMetric ? out : null;
}

function isSparklineSourceStepNewer(a, b) {
  const aMs = Number(a?.createdAtMs || 0);
  const bMs = Number(b?.createdAtMs || 0);
  if (aMs !== bMs) return aMs > bMs;
  const aAg = Number(a?.agentIndex || 0);
  const bAg = Number(b?.agentIndex || 0);
  if (aAg !== bAg) return aAg > bAg;
  return Number(a?.stepIndex || 0) > Number(b?.stepIndex || 0);
}

function buildSlimSparklineSteps(active, maxSteps = MAX_SLIM_SPARKLINE_STEPS) {
  if (!active || typeof active !== 'object' || maxSteps <= 0) return [];
  const agents = Array.isArray(active.agents) ? active.agents : [];
  const hasSubagents = Boolean(active.hasSubagents && agents.length > 1);
  if (!hasSubagents) {
    const mainAgent = agents.find((ag) => ag?.isMain);
    const source = Array.isArray(active.recentSteps)
      ? active.recentSteps
      : Array.isArray(mainAgent?.recentSteps)
        ? mainAgent.recentSteps
        : [];
    const out = [];
    for (let i = 0; i < source.length && out.length < maxSteps; i += 1) {
      const projected = projectSparklineStep(source[i]);
      if (projected) out.push(projected);
    }
    return out;
  }
  const lists = [];
  const seenLists = new Set();
  for (const ag of agents) {
    const steps = ag?.isMain ? ag.recentSteps || active.recentSteps : ag?.recentSteps;
    if (Array.isArray(steps) && steps.length > 0 && !seenLists.has(steps)) {
      seenLists.add(steps);
      lists.push(steps);
    }
  }
  if (lists.length === 0) return [];
  if (lists.length === 1) {
    const out = [];
    for (let i = 0; i < lists[0].length && out.length < maxSteps; i += 1) {
      const projected = projectSparklineStep(lists[0][i]);
      if (projected) out.push(projected);
    }
    return out;
  }
  const cursors = new Array(lists.length).fill(0);
  const out = [];
  while (out.length < maxSteps) {
    let bestListIdx = -1;
    let bestStep = null;
    for (let i = 0; i < lists.length; i += 1) {
      if (cursors[i] >= lists[i].length) continue;
      const cand = lists[i][cursors[i]];
      if (bestListIdx < 0 || isSparklineSourceStepNewer(cand, bestStep)) {
        bestListIdx = i;
        bestStep = cand;
      }
    }
    if (bestListIdx < 0) break;
    cursors[bestListIdx] += 1;
    const projected = projectSparklineStep(bestStep);
    if (projected) out.push(projected);
  }
  return out;
}

function projectDisplayTelemetry(payload, requestedRevision, { omitSteps = false } = {}) {
  const active = payload?.activeConversation;
  if (!active || typeof active !== 'object') {
    return omitSteps ? { ...payload, stepsOmitted: true } : payload;
  }
  const agents = Array.isArray(active.agents) ? active.agents : [];
  if (omitSteps) {
    const sparklineSteps = buildSlimSparklineSteps(active);
    return {
      ...payload,
      stepsOmitted: true,
      activeConversation: {
        ...active,
        recentSteps: undefined,
        ...(sparklineSteps.length > 0 ? { sparklineSteps } : {}),
        agents: agents.map((agent) =>
          Object.prototype.hasOwnProperty.call(agent, 'recentSteps')
            ? { ...agent, recentSteps: undefined }
            : agent
        ),
      },
    };
  }
  const endpointKey = payload.endpoint?.id || LOCAL_ENDPOINT_ID;
  const sourceSteps = [active.recentSteps, ...agents.map((agent) => agent.recentSteps)];
  let projected;
  let revision;
  if (typeof requestedRevision === 'string') {
    const cacheKey = `${endpointKey}::${active.cascadeId || '__empty__'}`;
    const scope = [
      endpointKey,
      payload.account?.status,
      payload.account?.email || payload.account?.name || '',
      active.cascadeId,
      ...agents.map((agent) => agent.agentId),
    ];
    const previous = displayStepsCache.get(cacheKey);
    if (previous && isDeepStrictEqual(scope, previous.scope) &&
        sourceSteps.every((steps, index) => (steps && previous.sources[index]?.deref() === steps) ||
          haveSameDisplaySteps(previous.steps[index], steps))) {
      ({ revision, steps: projected } = previous);
      previous.sources = sourceSteps.map((steps) => steps ? new WeakRef(steps) : undefined);
      displayStepsCache.delete(cacheKey);
      displayStepsCache.set(cacheKey, previous);
    } else {
      revision = randomUUID();
      projected = sourceSteps.map((steps) => steps?.map(projectDisplayStep));
      if (!displayStepsCache.has(cacheKey) && displayStepsCache.size >= MAX_DISPLAY_STEP_CACHE_ENTRIES) {
        displayStepsCache.delete(displayStepsCache.keys().next().value);
      }
      displayStepsCache.delete(cacheKey);
      displayStepsCache.set(cacheKey, {
        scope,
        steps: projected,
        revision,
        sources: sourceSteps.map((steps) => steps ? new WeakRef(steps) : undefined),
      });
    }
  }
  projected ||= sourceSteps.map((steps) => steps?.map(projectDisplayStep));
  const stepsUnchanged = revision !== undefined && requestedRevision === revision;
  return {
    ...payload,
    ...(revision ? { stepRevision: revision, stepsUnchanged } : {}),
    activeConversation: {
      ...active,
      recentSteps: stepsUnchanged ? undefined : projected[0],
      agents: agents.map((agent, index) => projected[index + 1]
        ? { ...agent, recentSteps: stepsUnchanged ? undefined : projected[index + 1] }
        : agent),
    },
  };
}

const MAX_PROMPT_CACHE_DESKTOP_TIMERS = 8;
const MAX_NOTIFIED_PROMPT_CACHE_CYCLES = 64;
const promptCacheDesktopTimers = new Map();
const notifiedPromptCacheDesktopCycles = new Set();

function rememberNotifiedPromptCacheCycle(cycleKey) {
  if (!cycleKey) return;
  if (notifiedPromptCacheDesktopCycles.has(cycleKey)) {
    notifiedPromptCacheDesktopCycles.delete(cycleKey);
  }
  notifiedPromptCacheDesktopCycles.add(cycleKey);
  while (notifiedPromptCacheDesktopCycles.size > MAX_NOTIFIED_PROMPT_CACHE_CYCLES) {
    const oldest = notifiedPromptCacheDesktopCycles.values().next().value;
    if (!oldest) break;
    notifiedPromptCacheDesktopCycles.delete(oldest);
  }
}

function clearPromptCacheDesktopTimerForKey(timerKey) {
  const existing = promptCacheDesktopTimers.get(timerKey);
  if (existing?.timer) {
    clearTimeout(existing.timer);
  }
  promptCacheDesktopTimers.delete(timerKey);
}

export function clearPromptCacheDesktopAlerts() {
  for (const rec of promptCacheDesktopTimers.values()) {
    if (rec?.timer) clearTimeout(rec.timer);
  }
  promptCacheDesktopTimers.clear();
}

export function resetPromptCacheDesktopAlertState() {
  clearPromptCacheDesktopAlerts();
  notifiedPromptCacheDesktopCycles.clear();
}

function formatPromptCacheDesktopNotificationCopy(evalRes) {
  const remText = formatPromptCacheCountdown(evalRes.remainingSec);
  const ctxText = formatPromptCacheContextSummary(evalRes.contextPct, evalRes.contextTokens);
  const modelText = evalRes.modelLabel || evalRes.modelFamily || 'Model';
  const sessionText = String(evalRes.title || '').trim();
  const shortSession = sessionText.length > 32 ? `${sessionText.slice(0, 31)}…` : sessionText;
  return {
    title: `Main session cache expiring (~${remText} left)`,
    body: `${shortSession ? `${shortSession} · ` : ''}${modelText} · Context ${ctxText}. Resume or run /compact while warm.`,
  };
}

function sendOsDesktopNotification(title, body, { platform = process.platform, execFileFn = execFile } = {}) {
  const cleanTitle = String(title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 140);
  const cleanBody = String(body || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 240);
  if (!cleanTitle || typeof execFileFn !== 'function') return;
  try {
    if (platform === 'darwin') {
      execFileFn(
        'osascript',
        [
          '-e',
          'on run argv',
          '-e',
          'display notification (item 2 of argv) with title (item 1 of argv)',
          '-e',
          'end run',
          '--',
          cleanTitle,
          cleanBody,
        ],
        { timeout: 5000 },
        () => {}
      );
      return;
    }
    if (platform === 'win32') {
      const psScript = [
        "$ErrorActionPreference = 'SilentlyContinue'",
        '$t = [string]$env:AG_PC_TITLE',
        '$b = [string]$env:AG_PC_BODY',
        'try {',
        '  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
        '  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
        '  $escT = [System.Security.SecurityElement]::Escape($t)',
        '  $escB = [System.Security.SecurityElement]::Escape($b)',
        '  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
        '  $xml.LoadXml("<toast><visual><binding template=`"ToastGeneric`"><text>$escT</text><text>$escB</text></binding></visual></toast>")',
        '  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
        '  $appId = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"',
        '  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)',
        '} catch {}',
      ].join('; ');
      execFileFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
        {
          timeout: 6000,
          windowsHide: true,
          env: {
            ...process.env,
            AG_PC_TITLE: cleanTitle,
            AG_PC_BODY: cleanBody,
          },
        },
        () => {}
      );
      return;
    }
    execFileFn(
      'notify-send',
      ['-a', 'Antigravity Usage Monitor', '-u', 'normal', '--', cleanTitle, cleanBody],
      { timeout: 5000 },
      () => {}
    );
  } catch {
    // Desktop notifications are best-effort; ignore failures silently.
  }
}

export function syncPromptCacheDesktopAlertTimer(
  promptCache,
  settings,
  {
    endpointId = LOCAL_ENDPOINT_ID,
    nowMs = Date.now(),
    platform = process.platform,
    execFileFn = execFile,
    dispatchDesktopNotificationFn = null,
    getLatestSettingsFn = loadSettings,
  } = {}
) {
  const cascadeKey = String(promptCache?.cascadeId || '').trim().toLowerCase();
  const timerKey = `${String(endpointId || LOCAL_ENDPOINT_ID)}::${cascadeKey}`;

  if (
    !settings ||
    settings.promptCacheAlertEnabled !== true ||
    settings.promptCacheDesktopNotify !== true
  ) {
    clearPromptCacheDesktopAlerts();
    return { action: 'disabled' };
  }
  if (!cascadeKey) {
    return { action: 'noop' };
  }
  if (lsRuntimeEndpoint.addr === 'test.invalid' && typeof dispatchDesktopNotificationFn !== 'function') {
    clearPromptCacheDesktopTimerForKey(timerKey);
    return { action: 'skipped_test_env' };
  }

  const evalRes = evaluatePromptCacheStatus(promptCache, settings, nowMs);
  if (!evalRes.cycleKey || notifiedPromptCacheDesktopCycles.has(evalRes.cycleKey)) {
    clearPromptCacheDesktopTimerForKey(timerKey);
    return { action: 'already_notified_or_empty' };
  }
  if (evalRes.hasRunningSubagents || evalRes.waitingApproval) {
    clearPromptCacheDesktopTimerForKey(timerKey);
    return { action: 'paused_busy' };
  }

  const dispatchNow = (currentEval) => {
    if (!currentEval.cycleKey || notifiedPromptCacheDesktopCycles.has(currentEval.cycleKey)) return false;
    rememberNotifiedPromptCacheCycle(currentEval.cycleKey);
    const copy = formatPromptCacheDesktopNotificationCopy(currentEval);
    if (typeof dispatchDesktopNotificationFn === 'function') {
      dispatchDesktopNotificationFn(copy, currentEval);
    } else {
      sendOsDesktopNotification(copy.title, copy.body, { platform, execFileFn });
    }
    return true;
  };

  if (evalRes.shouldAlert) {
    clearPromptCacheDesktopTimerForKey(timerKey);
    dispatchNow(evalRes);
    return { action: 'notified', cycleKey: evalRes.cycleKey };
  }

  if (evalRes.state === 'warm') {
    const triggerAtMs =
      evalRes.lastTouchMs + Math.max(0, evalRes.ttlSec - evalRes.warnBeforeSec) * 1000;
    const delayMs = Math.max(0, triggerAtMs - nowMs);
    const existing = promptCacheDesktopTimers.get(timerKey);
    if (
      existing &&
      existing.cycleKey === evalRes.cycleKey &&
      Math.abs(existing.triggerAtMs - triggerAtMs) <= 1000
    ) {
      return { action: 'kept_timer', cycleKey: evalRes.cycleKey, delayMs };
    }
    clearPromptCacheDesktopTimerForKey(timerKey);
    const timer = setTimeout(() => {
      promptCacheDesktopTimers.delete(timerKey);
      const latestSettings =
        typeof getLatestSettingsFn === 'function' ? getLatestSettingsFn() : settings;
      if (
        latestSettings?.promptCacheAlertEnabled !== true ||
        latestSettings?.promptCacheDesktopNotify !== true
      ) {
        return;
      }
      const firedEval = evaluatePromptCacheStatus(promptCache, latestSettings, Date.now());
      if (firedEval.shouldAlert) {
        dispatchNow(firedEval);
      }
    }, delayMs);
    timer?.unref?.();
    promptCacheDesktopTimers.set(timerKey, {
      cycleKey: evalRes.cycleKey,
      triggerAtMs,
      timer,
    });
    while (promptCacheDesktopTimers.size > MAX_PROMPT_CACHE_DESKTOP_TIMERS) {
      const oldestKey = promptCacheDesktopTimers.keys().next().value;
      if (!oldestKey) break;
      clearPromptCacheDesktopTimerForKey(oldestKey);
    }
    return { action: 'scheduled', cycleKey: evalRes.cycleKey, delayMs };
  }

  clearPromptCacheDesktopTimerForKey(timerKey);
  return { action: 'cleared', state: evalRes.state };
}

export async function executeTelemetryAction(data, opts = {}) {
  if (String(data?.scope || '').trim() === 'efficiency') {
    return executeEfficiencyAction(data, opts);
  }
  const perfT0 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  const { onRestart = null } = opts || {};
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const isRemote = epCtx.isRemote;
  const rawConvId = String(
    data?.conversationId || (isRemote ? '' : process.env.ANTIGRAVITY_CONVERSATION_ID || '')
  ).trim();
  const convId = rawConvId && !/[\\/]|\.\./.test(rawConvId) ? rawConvId : '';
  const force = data?.force === '1' || data?.force === true;
  if (lsRuntimeEndpoint.addr !== 'test.invalid') {
    if (!isRemote && !lsRuntimeEndpoint.baseUrl) {
      await ensureLsEndpointDiscovered({ force: false });
    }
  }
  const rawScope = String(data?.scope || '').trim();
  const scope =
    rawScope === 'consumption' ||
    rawScope === 'consumption-presets' ||
    rawScope === 'conversation'
      ? rawScope
      : '';
  const filterOpts = {
    range: data?.range || 'all',
    startMs: sanitizePositiveFiniteMs(data?.startMs),
    endMs: sanitizePositiveFiniteMs(data?.endMs),
    ...(scope ? { scope } : {}),
    endpoint: epCtx.endpoint,
  };
  let payload;
  trackEndpointRequestStart(epCtx.endpoint);
  try {
    payload = await buildTelemetryPayload(convId, force, filterOpts);
  } catch (err) {
    if (
      lsRuntimeEndpoint.addr !== 'test.invalid' &&
      bootBundleVersion &&
      String(computeRuntimeCodeVersion()) !== String(bootBundleVersion)
    ) {
      if (typeof onRestart === 'function') {
        onRestart();
      } else {
        scheduleSidecarRestart(150);
      }
    }
    throw err;
  } finally {
    trackEndpointRequestEnd(epCtx.endpoint);
    const perfNow = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
    recordBackendPerfSpan('telemetry.build', Math.max(0, perfNow - perfT0));
  }
  if (
    bootBundleVersion &&
    payload?.uiBundleVersion &&
    String(payload.uiBundleVersion) !== String(bootBundleVersion)
  ) {
    if (typeof onRestart === 'function') {
      onRestart();
    } else {
      scheduleSidecarRestart(150);
    }
  }
  const isScopedConsumptionPayload =
    payload?.scope === 'consumption' || payload?.scope === 'consumption-presets';
  if (!isScopedConsumptionPayload && payload?.activeConversation?.promptCache) {
    syncPromptCacheDesktopAlertTimer(payload.activeConversation.promptCache, payload.settings, {
      endpointId: epCtx.id,
    });
  }
  const responsePayload =
    !isScopedConsumptionPayload && data?.stepDetails === 'display'
      ? projectDisplayTelemetry(payload, data.stepRevision)
      : payload;
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(responsePayload),
  };
}

function sanitizePositiveSettingNumber(val, fallback) {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

export function executeSettingsAction(data) {
  const current = loadSettings();
  const payload = isPlainObject(data) ? stripEndpointField(data) : {};
  const nextPluginUpdateMode =
    payload.pluginUpdateMode !== undefined
      ? normalizePluginUpdateMode(payload.pluginUpdateMode)
      : typeof payload.autoUpdatePlugin === 'boolean'
        ? normalizePluginUpdateMode(payload.autoUpdatePlugin ? 'manual' : 'off')
        : normalizePluginUpdateMode(current.pluginUpdateMode, current.autoUpdatePlugin);
  const nextWindowMountMode =
    payload.windowMountMode !== undefined
      ? normalizeWindowMountMode(payload.windowMountMode)
      : typeof payload.enableWindowOverlay === 'boolean'
        ? payload.enableWindowOverlay
          ? current.windowMountMode === 'composer'
            ? 'composer'
            : 'dual'
          : 'sidebar'
        : normalizeWindowMountMode(current.windowMountMode, current.enableWindowOverlay);
  const nextModelDisplayMode =
    payload.modelDisplayMode !== undefined
      ? normalizeModelDisplayMode(payload.modelDisplayMode)
      : typeof payload.showUpstreamModel === 'boolean'
        ? payload.showUpstreamModel
          ? 'upstream'
          : 'short'
        : normalizeModelDisplayMode(current.modelDisplayMode, current.showUpstreamModel);
  const nextModernUi =
    payload.modernUi !== undefined
      ? normalizeModernUi(payload.modernUi)
      : payload.experimentalModernUi !== undefined
        ? normalizeModernUi(payload.experimentalModernUi)
        : normalizeModernUi(current.modernUi);
  const updated = normalizeFullSettings({
    ...current,
    ...payload,
    modernUi: nextModernUi,
    modelContextWindows: current.modelContextWindows,
    weeklyTokenBudget: sanitizePositiveSettingNumber(
      payload.weeklyTokenBudget ?? payload.weeklyTokenLimit,
      current.weeklyTokenBudget
    ),
    weeklyCostBudget: sanitizePositiveSettingNumber(
      payload.weeklyCostBudget,
      current.weeklyCostBudget
    ),
    modelDisplayMode: nextModelDisplayMode,
    pluginUpdateMode: nextPluginUpdateMode,
    windowMountMode: nextWindowMountMode,
  });
  if (!saveJson(SETTINGS_FILE, updated)) {
    return {
      ok: false,
      status: 500,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'Failed to persist settings' }),
    };
  }
  if (
    updated.promptCacheAlertEnabled !== true ||
    updated.promptCacheDesktopNotify !== true
  ) {
    clearPromptCacheDesktopAlerts();
  }
  const prevMountMode = normalizeWindowMountMode(
    current.windowMountMode,
    current.enableWindowOverlay
  );
  const contextWindowScopeChanged =
    (updated.contextWindowMainEnabled === true) !== (current.contextWindowMainEnabled === true) ||
    (updated.contextWindowSwarmEnabled === true) !== (current.contextWindowSwarmEnabled === true);
  const affectsBackendTelemetry =
    updated.weeklyLimitMode !== current.weeklyLimitMode ||
    updated.weeklyTokenBudget !== current.weeklyTokenBudget ||
    updated.weeklyCostBudget !== current.weeklyCostBudget ||
    (updated.detectExternalQuotaUsage === true) !== (current.detectExternalQuotaUsage === true) ||
    updated.enableWindowOverlay !== (current.enableWindowOverlay !== false) ||
    updated.windowMountMode !== prevMountMode ||
    contextWindowScopeChanged;
  inFlightRequests.clear();
  if (affectsBackendTelemetry) {
    clearTelemetryBuilderMemo();
  }
  if (
    updated.enableWindowOverlay !== (current.enableWindowOverlay !== false) ||
    updated.windowMountMode !== prevMountMode ||
    (updated.autoCloseLocalWindowOnSsh === true) !== (current.autoCloseLocalWindowOnSsh === true)
  ) {
    void notifyWindowOverlaySetting(updated.enableWindowOverlay);
  } else if (contextWindowScopeChanged) {
    void notifyModelContextWindowsChanged();
  }
  if ((updated.enableCliStatusLine === true) !== (current.enableCliStatusLine === true)) {
    ensureCliStatusLineConfigured({ enabled: updated.enableCliStatusLine === true });
  }
  if (
    typeof standalonePortListener === 'function' &&
    Number(updated.standalonePort || 0) !== Number(current.standalonePort || 0)
  ) {
    try {
      standalonePortListener(Number(updated.standalonePort || 0));
    } catch {
      // 忽略独立端口热重载回调异常
    }
  }
  if (typeof prismSettingsSyncListener === 'function') {
    try {
      void prismSettingsSyncListener(updated, current);
    } catch {
      // Ignore Prism settings broadcast errors
    }
  }
  return {
    ok: true,
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    updated,
    body: JSON.stringify(updated),
  };
}

export async function executeModelContextWindowAction(data, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const { modelId, option } = data || {};
  const respond = (status, payload) => ({
    status,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(payload),
  });
  if (!isContextWindowSettingId(modelId) || (option !== null && !isContextWindowOption(option))) {
    return respond(400, { error: 'Invalid model context window' });
  }

  async function loadGroupsForEndpoint(targetEndpoint) {
    const [{ userStatus }, catalog] = await Promise.all([
      callLsRpc('GetUserStatus', {}, 5000, targetEndpoint),
      getContextModelCatalog(targetEndpoint),
    ]);
    const configs = userStatus?.cascadeModelConfigData?.clientModelConfigs;
    if (!Array.isArray(configs) || configs.length === 0) return null;
    const models = getContextWindowModels(configs, catalog);
    return getContextWindowGroups(models);
  }

  let group;
  let verifiedHostConfigs = false;
  trackEndpointRequestStart(epCtx.endpoint);
  try {
    let groups = null;
    try {
      groups = await loadGroupsForEndpoint(epCtx.endpoint);
    } catch {
      groups = null;
    }
    if (epCtx.isRemote && !groups) {
      // 仅在远端 RPC 异常或未返回模型配置时安全回退本机校验；远端已成功返回时绝不放宽其档位限制
      try {
        groups = await loadGroupsForEndpoint(null);
      } catch {
        groups = null;
      }
    }
    if (Array.isArray(groups)) {
      verifiedHostConfigs = true;
      group = groups.find(({ id }) => id === modelId);
    }
  } finally {
    trackEndpointRequestEnd(epCtx.endpoint);
  }
  if (!verifiedHostConfigs) {
    if (option !== null || modelId.startsWith('model:')) {
      return respond(503, { error: 'Unable to verify the host model configuration' });
    }
  }
  if (option !== null && (!group || resolveContextWindowOption(group, option) === null)) {
    return respond(400, { error: 'This context window is not available for the selected model' });
  }
  const current = loadSettings();
  for (const id of group?.members || []) delete current.modelContextWindows[id];
  if (option === null) {
    delete current.modelContextWindows[modelId];
  } else {
    current.modelContextWindows[modelId] = option;
  }
  if (!saveJson(SETTINGS_FILE, current)) {
    return respond(500, { error: 'Failed to persist model context window' });
  }
  inFlightRequests.clear();
  clearTelemetryBuilderMemo();
  void notifyModelContextWindowsChanged();
  return respond(200, { modelContextWindows: current.modelContextWindows });
}

export function executeResetSettingsAction() {
  const current = loadSettings();
  const updated = createDefaultSettingsObject();
  if (!saveJson(SETTINGS_FILE, updated)) {
    return {
      ok: false,
      status: 500,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'Failed to reset settings' }),
    };
  }
  inFlightRequests.clear();
  clearTelemetryBuilderMemo();
  const prevMountMode = normalizeWindowMountMode(
    current.windowMountMode,
    current.enableWindowOverlay
  );
  if (
    updated.enableWindowOverlay !== (current.enableWindowOverlay !== false) ||
    updated.windowMountMode !== prevMountMode
  ) {
    void notifyWindowOverlaySetting(updated.enableWindowOverlay);
  } else if (
    Object.keys(current.modelContextWindows).length ||
    current.contextWindowMainEnabled === true ||
    current.contextWindowSwarmEnabled === true
  ) {
    void notifyModelContextWindowsChanged();
  }
  if ((updated.enableCliStatusLine === true) !== (current.enableCliStatusLine === true)) {
    ensureCliStatusLineConfigured({ enabled: updated.enableCliStatusLine === true });
  }
  if (
    typeof standalonePortListener === 'function' &&
    Number(updated.standalonePort || 0) !== Number(current.standalonePort || 0)
  ) {
    try {
      standalonePortListener(Number(updated.standalonePort || 0));
    } catch {
      // 忽略独立端口热重载回调异常
    }
  }
  if (typeof prismSettingsSyncListener === 'function') {
    try {
      void prismSettingsSyncListener(updated, current);
    } catch {
      // Ignore Prism settings broadcast errors
    }
  }
  return {
    ok: true,
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    updated,
    body: JSON.stringify(updated),
  };
}

export function executeRebuildCacheAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const ok = epCtx.isRemote
    ? clearRemoteEndpointCaches(epCtx.id)
    : clearRuntimeCaches();
  if (!ok) {
    return {
      ok: false,
      status: 500,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'Failed to clear trajectory cache' }),
    };
  }
  const cachePrefix = `${epCtx.id}::`;
  for (const key of Array.from(displayStepsCache.keys())) {
    if (key.startsWith(cachePrefix)) {
      displayStepsCache.delete(key);
    }
  }
  clearScannerRuntimeMemos(epCtx.isRemote ? epCtx.id : null);
  clearTelemetryBuilderMemo(epCtx.id);
  clearEfficiencyActionMemo(epCtx.id);
  return {
    ok: true,
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({ ok: true, endpointId: epCtx.id, clearedAt: Date.now() }),
  };
}

export async function executeCloudSyncAction() {
  const cloudStatus = await syncCloudCatalog({ force: true });
  clearTelemetryBuilderMemo();
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({ ok: !cloudStatus.lastSyncError, cloudStatus }),
  };
}

export async function executePluginUpdateAction() {
  const result = await performPluginUpdate({ isAuto: false });
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({ ...result, cloudStatus: getCloudStatus() }),
  };
}

export async function executeAccountCredentialAction(data, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  if (epCtx.isRemote) {
    return {
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ supported: false, accounts: [], error: 'unsupported' }),
    };
  }
  const cleanData = stripEndpointField(data);
  const result = await handleAccountCredentialAction(cleanData);
  if (cleanData?.action === 'switch') {
    clearTelemetryBuilderMemo(LOCAL_ENDPOINT_ID);
  }
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

export async function executeBridgeRelaunchAction() {
  ensureIdeRemoteDebuggingArgv({ enabled: true });
  const launchConfig = await ensureDesktopLaunchEntriesConfigured({ enabled: true }).catch(
    () => null
  );
  const result = await triggerDesktopHostRelaunch({
    stalePortFiles: resolveDevToolsPortCandidates(),
    readOnlyShortcutPaths: launchConfig?.readOnlyPaths || [],
  });
  return {
    status: result.ok ? 200 : Number(result.status || 500),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

export function executeCliStatusLineAction(rawAction) {
  const action = String(rawAction || '').trim();
  if (action !== 'force_install' && action !== 'clear_flags') {
    return {
      status: 400,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'Unsupported CLI statusLine action' }),
    };
  }

  let current = loadSettings();
  if (action === 'force_install' && current.enableCliStatusLine !== true) {
    const nextSettings = normalizeFullSettings({
      ...current,
      enableCliStatusLine: true,
    });
    if (saveJson(SETTINGS_FILE, nextSettings)) {
      current = nextSettings;
    }
  }

  const result = ensureCliStatusLineConfigured({
    enabled: true,
    forceReplaceCustom: action === 'force_install',
    preserveManagedFlags: false,
  });
  const cliStatusLine = getCliStatusLineRuntimeStatus();
  const ok = Boolean(result?.updated || result?.alreadyConfigured || cliStatusLine.configured);
  return {
    status: ok ? 200 : 500,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({
      ok,
      action,
      result,
      cliStatusLine,
      settings: current,
    }),
  };
}

export function executeSessionMigrationCatalogAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  if (epCtx.isRemote) {
    return {
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({
        available: false,
        sqliteSupported: false,
        clients: [],
        sessionsByClient: {},
        desktopProjects: [],
        error: 'unsupported_remote',
      }),
    };
  }
  const catalog = getSessionMigrationCatalog();
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(catalog),
  };
}

export function executeSessionMigrationMigrateAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  if (epCtx.isRemote) {
    return {
      status: 400,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'unsupported_remote', results: [] }),
    };
  }
  const cleanData = stripEndpointField(data);
  const result = migrateSessions(cleanData);
  if (result.migratedCount > 0) {
    clearScannerRuntimeMemos(LOCAL_ENDPOINT_ID);
    clearTelemetryBuilderMemo(LOCAL_ENDPOINT_ID);
  }
  return {
    status: Number(result.status || (result.ok ? 200 : 400)),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

export function executeExportFileAction(data, opts = {}) {
  const result = writeLocalExportFile(data || {}, {
    ...(opts?.exportDir ? { overrideDir: opts.exportDir } : {}),
    ...(opts?.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(opts?.fallbackDataDir ? { fallbackDataDir: opts.fallbackDataDir } : {}),
  });
  return {
    status: Number(result.status || (result.ok ? 200 : 400)),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

export function executeQuotaReservationLogAction() {
  const snapshot = getQuotaReservationLogSnapshot();
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({ ok: true, ...snapshot }),
  };
}

const EFFICIENCY_MEMO_MAX_ENTRIES = 16;
const EFFICIENCY_MEMO_TTL_MS = 15_000;
const efficiencyResponseMemo = new Map();

export function clearEfficiencyActionMemo(endpointId = null) {
  if (!endpointId) {
    efficiencyResponseMemo.clear();
    return;
  }
  const prefix = `${String(endpointId)}::`;
  for (const key of Array.from(efficiencyResponseMemo.keys())) {
    if (key.startsWith(prefix)) {
      efficiencyResponseMemo.delete(key);
    }
  }
}

export function executeEfficiencyAction(data = undefined, opts = {}) {
  const perfT0 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const endpoint = epCtx.endpoint;
  const endpointId = endpoint?.id || LOCAL_ENDPOINT_ID;
  const range = String(data?.range || 'cycle').trim().toLowerCase() || 'cycle';
  const customStartMs = sanitizePositiveFiniteMs(data?.customStartMs ?? data?.startMs);
  const customEndMs = sanitizePositiveFiniteMs(data?.customEndMs ?? data?.endMs);
  const conversationIds = normalizeConversationIdsList(data?.conversationIds);
  const projectKeys = normalizeProjectKeysList(data?.projectKeys ?? data?.projects);
  const includeCatalog =
    data?.includeCatalog === '1' ||
    data?.includeCatalog === true ||
    conversationIds.length > 0 ||
    projectKeys.length > 0;
  const force = data?.force === '1' || data?.force === true;

  const ctx = getLatestEfficiencyContext(endpoint);
  const cacheStore = getEndpointCacheStore(endpoint);
  let cacheEntryCount = 0;
  let cacheTotalSteps = 0;
  for (const [, entry] of cacheStore.listCachedTrajectoryEntries()) {
    cacheEntryCount += 1;
    cacheTotalSteps += Array.isArray(entry?.steps) ? entry.steps.length : 0;
  }
  const ledgerSize = getQuotaLedgerSize();
  const memoKey = [
    endpointId,
    ctx.accountScope,
    range,
    customStartMs,
    customEndMs,
    conversationIds.join(','),
    projectKeys.join('|'),
    includeCatalog ? 'cat1' : 'cat0',
    ctx.usageRevision,
    cacheEntryCount,
    cacheTotalSteps,
    ledgerSize,
  ].join('::');

  const nowMs = Date.now();
  if (!force) {
    const cached = efficiencyResponseMemo.get(memoKey);
    if (cached && nowMs - cached.ts < EFFICIENCY_MEMO_TTL_MS) {
      efficiencyResponseMemo.delete(memoKey);
      efficiencyResponseMemo.set(memoKey, cached);
      return {
        status: 200,
        contentType: 'application/json',
        headers: { 'Cache-Control': 'no-store' },
        body: cached.body,
      };
    }
  }

  const payload = buildQuotaEfficiencyPayload({
    endpoint,
    accountScope: ctx.accountScope,
    resolveStepModel: ctx.resolveStepModel,
    range,
    customStartMs,
    customEndMs,
    cycleStartMs: ctx.cycleStartMs,
    nowMs,
    hasDedicatedCarbonPool: ctx.hasDedicatedCarbonPool,
    hasDedicatedArgonPool: ctx.hasDedicatedArgonPool,
    conversationIds,
    projectKeys,
    includeCatalog,
  });
  const body = JSON.stringify(payload);
  if (!efficiencyResponseMemo.has(memoKey) && efficiencyResponseMemo.size >= EFFICIENCY_MEMO_MAX_ENTRIES) {
    efficiencyResponseMemo.delete(efficiencyResponseMemo.keys().next().value);
  }
  efficiencyResponseMemo.set(memoKey, { ts: nowMs, body });

  const perfNow = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  recordBackendPerfSpan('efficiency.build', Math.max(0, perfNow - perfT0));

  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body,
  };
}

export function executeRevealFileAction(data, opts = {}) {
  const result = revealLocalExportFile(data?.filePath, {
    ...(opts?.platform ? { platform: opts.platform } : {}),
    ...(typeof opts?.spawnFn === 'function' ? { spawnFn: opts.spawnFn } : {}),
  });
  return {
    status: Number(result.status || (result.ok ? 200 : 400)),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

export async function executePrismHomeSnapshotAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const snapshot = await buildPrismHomeSnapshot({
    range: data?.range || 'all',
    workspace: data?.workspace || 'all',
    includeArchived: data?.includeArchived !== 'false' && data?.includeArchived !== false,
    force: data?.force === '1' || data?.force === true,
    conversationId: String(data?.conversationId || '').trim(),
    endpoint: epCtx.endpoint,
  });
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(snapshot),
  };
}

export function executePrismSettingsSyncAction(data = undefined) {
  const mappedPatch = mapPrismPatchToSettingsPatch(data);
  if (Object.keys(mappedPatch).length === 0) {
    const current = loadSettings();
    return {
      ok: true,
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      updated: current,
      body: JSON.stringify(current),
    };
  }
  return executeSettingsAction(mappedPatch);
}

export async function executePrismWallpaperAction(data = undefined) {
  if (typeof prismWallpaperHandler !== 'function') {
    return {
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({
        ok: true,
        available: false,
        config: { enabled: false },
      }),
    };
  }
  const raw = data && typeof data === 'object' ? data : {};
  const action = String(raw.action || 'status');
  let payload;
  if (raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload)) {
    payload = raw.payload;
  } else {
    payload = { ...raw };
    delete payload.action;
  }
  const res = await prismWallpaperHandler(action, payload);
  return {
    status: Number(res?.status || 200),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(res?.body ?? res ?? { ok: true }),
  };
}

export function executePrismOmniStatusAction() {
  const status =
    typeof prismOmniStatusProvider === 'function'
      ? prismOmniStatusProvider()
      : { ok: true, active: false, port: 0 };
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(status),
  };
}

export function executePerfTelemetryGetAction(data = undefined) {
  const payload = readPerfTelemetryStore({
    limit: data?.limit,
    source: data?.source,
    clear: data?.clear,
  });
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(payload),
  };
}

export function executePerfTelemetryPostAction(data = undefined) {
  if (!isPlainObject(data)) {
    return {
      status: 400,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'Invalid perf telemetry payload' }),
    };
  }
  const result = ingestPerfTelemetrySnapshot(data);
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

const BRIDGE_ROUTE_LOOKUP = new Map(
  BRIDGE_API_ROUTE_DEFS.map((r) => [`${r.method}:${r.path}`, r.action])
);

export async function dispatchBridgeApiRequest(pathname, method, data, opts = undefined) {
  const action = BRIDGE_ROUTE_LOOKUP.get(`${String(method || '').toUpperCase()}:${pathname}`);
  switch (action) {
    case 'telemetry':
      return executeTelemetryAction(data, opts);
    case 'settings':
      if (isPlainObject(data) && data.__bridgeAction === 'relaunch') {
        return executeBridgeRelaunchAction();
      }
      if (isPlainObject(data) && typeof data.__cliStatusLineAction === 'string') {
        return executeCliStatusLineAction(data.__cliStatusLineAction);
      }
      if (isPlainObject(data) && data.__sessionMigrationAction === 'catalog') {
        return executeSessionMigrationCatalogAction(data, opts);
      }
      if (isPlainObject(data) && data.__sessionMigrationAction === 'migrate') {
        return executeSessionMigrationMigrateAction(data.payload || data, opts);
      }
      if (isPlainObject(data) && data.__exportFileAction === 'save') {
        return executeExportFileAction(data.payload || data, opts);
      }
      if (isPlainObject(data) && data.__exportFileAction === 'reveal') {
        return executeRevealFileAction(data.payload || data, opts);
      }
      if (isPlainObject(data) && data.__quotaReservationAction === 'log') {
        return executeQuotaReservationLogAction();
      }
      if (isPlainObject(data) && data.__efficiencyAction === 'get') {
        return executeEfficiencyAction(data.payload || data, opts);
      }
      return executeSettingsAction(data);
    case 'accounts_get':
      return executeAccountCredentialAction(undefined, opts);
    case 'accounts_update':
      return executeAccountCredentialAction(data, opts);
    case 'context_window':
      return executeModelContextWindowAction(data, opts);
    case 'settings_reset':
      return executeResetSettingsAction();
    case 'cache_rebuild':
      return executeRebuildCacheAction(data, opts);
    case 'cloud_sync':
      return executeCloudSyncAction();
    case 'plugin_update':
      return executePluginUpdateAction();
    case 'bridge_relaunch':
      return executeBridgeRelaunchAction();
    case 'session_migration_catalog':
      return executeSessionMigrationCatalogAction(data, opts);
    case 'session_migration_migrate':
      return executeSessionMigrationMigrateAction(data, opts);
    case 'export_file':
      return executeExportFileAction(data, opts);
    case 'reveal_file':
      return executeRevealFileAction(data, opts);
    case 'quota_reservation_log':
      return executeQuotaReservationLogAction();
    case 'efficiency':
      return executeEfficiencyAction(data, opts);
    case 'prism_home_snapshot':
      return executePrismHomeSnapshotAction(data, opts);
    case 'prism_settings_sync':
      return executePrismSettingsSyncAction(data);
    case 'prism_wallpaper':
      return executePrismWallpaperAction(data);
    case 'prism_omni_status':
      return executePrismOmniStatusAction();
    case 'perf_telemetry_get':
      return executePerfTelemetryGetAction(data);
    case 'perf_telemetry_post':
      return executePerfTelemetryPostAction(data);
    default:
      return {
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Not found' }),
      };
  }
}

/**
 * 启动进程级双栖窗口桥接器（兼容 Sidecar 环境与独立后台守护进程环境）。
 *
 * @param {{ allowDynamicLs?: boolean, onRestart?: () => void }} [options]
 */
export function bootWindowBridgeRuntime({ allowDynamicLs = false, onRestart = null } = {}) {
  if (lsRuntimeEndpoint.addr === 'test.invalid') return null;
  if (!allowDynamicLs && !lsRuntimeEndpoint.addr) return null;

  if (loadSettings().enableCliStatusLine === true) {
    ensureCliStatusLineConfigured({ enabled: true });
  }

  const triggerRestart =
    typeof onRestart === 'function' ? onRestart : () => scheduleSidecarRestart(150);
  if (typeof onRestart === 'function') {
    setSidecarRestartHandler(onRestart);
  }

  if (!lsRuntimeEndpoint.baseUrl) {
    ensureLsEndpointDiscovered({ force: false }).catch(() => {});
  }

  const bridgeController = startDefaultWindowBridge({
    handleApiRequest: (pathname, method, data, ctx) =>
      dispatchBridgeApiRequest(pathname, method, data, {
        onRestart: triggerRestart,
        ...(ctx?.endpointId !== undefined ? { endpointId: ctx.endpointId } : {}),
      }),
    readAssetFn: readLocalAsync,
    bootBundleVersion,
    onVersionDrift: triggerRestart,
    onRemoteEndpointSynced: (ep) => {
      void warmRemoteSidecarHomeSnapshot(ep)
        .then((snap) => {
          if (
            snap?.settings?.autoCloseLocalWindowOnSsh === true ||
            ep?.remoteSidecarSettings?.autoCloseLocalWindowOnSsh === true
          ) {
            void bridgeController?.syncAllWindows?.({ forceReinject: false });
          }
        })
        .catch(() => {});
    },
  });

  if (process.env.AG_USAGE_DISABLE_PRISM_CDP === '1' || !bridgeController) {
    return bridgeController;
  }

  const prismHost = createPrismCdpHost({
    onTargetEvent: () => {
      try {
        bridgeController?.syncAllWindows?.({ forceReinject: false });
      } catch {}
    },
    onOpenMonitor: () => {
      if (standalonePortListener) {
        // Standalone listener already notified at boot; UI opens via overlay/standalone route
      }
    },
  });
  prismHost.start();

  const origStop = bridgeController.stop?.bind(bridgeController);
  return {
    ...bridgeController,
    getPrismHostStatus: () => prismHost.getStatus(),
    stop: async (opts) => {
      await prismHost.stop().catch(() => {});
      if (origStop) return await origStop(opts);
    },
  };
}

