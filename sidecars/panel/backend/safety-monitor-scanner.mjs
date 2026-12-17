/**
 * @fileoverview Read-only, incremental, low-memory Antigravity background safety-review log collector (`safety-monitor-scanner.mjs`).
 *
 * Tracks silent background safety-review calls (`sir_flash_lite` / `MODEL_TIER_FLASH_LITE` pre-checks and escalated
 * `severe_internal_risks_agy` / `gemini-4-hydrogen-sonar` reviews) from local Antigravity Desktop and CLI/ACP logs:
 * 1. Cross-platform discovery of Desktop `language_server.log` (Windows, macOS `~/Library/Logs/Antigravity` + legacy fallback with `realpathSync` dedup, Linux XDG) and CLI/ACP `log/cli-*.log` / `log/acp-server-*.log`;
 * 2. Read-only `openSync` + `fstatSync` incremental 256 KB chunked reads (bypasses Windows NTFS `Length=0` caching);
 * 3. Fast substring pre-filter + conjoined glog splitting + `activeByTid` goroutine state machine;
 * 4. Redacts any embedded secrets in parsed review reasons via `sanitizeSecretText`;
 * 5. Persists 1-minute rolling buckets and recent events to `DATA_DIR/safety_monitor_state.json`.
 */

import { homedir } from 'node:os';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  SAFETY_MONITOR_STATE_FILE,
  createDeferredPersistTimer,
  loadJson,
  lsRuntimeEndpoint,
  saveJson,
} from './config.mjs';
import { sanitizeSecretText } from './redact.mjs';

function smPushUniquePath(out, seen, rawPath) {
  const clean = String(rawPath || '').trim();
  if (clean && !seen.has(clean)) {
    seen.add(clean);
    out.push(clean);
  }
}

function smResolveAntigravityGeminiDir({ env = process.env, homeDir = homedir() } = {}) {
  const override = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim();
  if (override) return override;
  const home = String(homeDir || '').trim();
  return home ? join(home, '.gemini') : '';
}

function smGetAntigravityDesktopLogFiles({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  logFileName = 'language_server.log',
} = {}) {
  const dirs = [];
  const seen = new Set();
  const home = String(homeDir || '').trim();

  if (platform === 'win32') {
    const appData = String(env?.APPDATA || '').trim() || (home ? join(home, 'AppData', 'Roaming') : '');
    if (appData) smPushUniquePath(dirs, seen, join(appData, 'Antigravity', 'logs'));
  } else if (platform === 'darwin') {
    if (home) {
      smPushUniquePath(dirs, seen, join(home, 'Library', 'Logs', 'Antigravity'));
      smPushUniquePath(dirs, seen, join(home, 'Library', 'Application Support', 'Antigravity', 'logs'));
    }
  } else {
    const configHome = String(env?.XDG_CONFIG_HOME || '').trim() || (home ? join(home, '.config') : '');
    if (configHome) smPushUniquePath(dirs, seen, join(configHome, 'Antigravity', 'logs'));
  }

  return dirs.map((dir) => join(dir, logFileName));
}

export const SM_STATE_SCHEMA_VERSION = 1;
export const SM_REVIEW_EVENTS_SCHEMA = 3;
export const SM_MODEL_BREAKDOWN_SCHEMA = 1;
export const SM_CHARS_PER_TOKEN_MID = 3.5;
export const SM_MAX_MODEL_ALIASES = 32;
export const SM_SCAN_MIN_INTERVAL_MS = 4000;
export const SM_PERSIST_MIN_INTERVAL_MS = 60_000;
export const SM_PERSIST_URGENT_INTERVAL_MS = 5000;
export const SM_READ_CHUNK_BYTES = 256 * 1024;
export const SM_MAX_INITIAL_TAIL_BYTES = 32 * 1024 * 1024;
export const SM_MAX_BYTES_PER_SCAN = 16 * 1024 * 1024;
export const SM_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const SM_FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
export const SM_DAY_MS = 24 * 60 * 60 * 1000;
export const SM_MAX_RECENT_HEAVY_EVENTS = 512;
export const SM_MAX_RECENT_REVIEW_EVENTS = 2000;
export const SM_MAX_REVIEW_REASON_CHARS = 320;
export const SM_STEP_MAX_REASONS = 2;
export const SM_MAX_ACTIVE_TIDS = 256;
export const SM_ACTIVE_TID_TTL_MS = 5 * 60 * 1000;
export const SM_MAX_CLI_LOG_FILES = 16;
export const SM_FLASH_LITE_5H_WARN_THRESHOLD = 3600;
export const SM_HEAVY_BURST_15M_COUNT = 5;
export const SM_HEAVY_LARGE_TRAJ_CHARS = 150_000;

export const SM_CONJOINED_SPLIT_RE =
  /(?=(?:ERROR:\s+logging before google\.Init:\s+)?[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d{3,6}\s+\d+\s+[A-Za-z0-9_.-]+:\d+\])/;
export const SM_GLOG_HEADER_RE =
  /^(?:ERROR:\s+logging before google\.Init:\s+)?([IWEF])(\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\.(\d{3,6})\s+(\d+)\s+([A-Za-z0-9_.-]+):\d+\]\s*(.*)$/;
export const SM_TRAJ_LEN_RE = /^LLM Monitor ([^:]+):\s*Trajectory formatted,\s*length:\s*(\d+)/;
export const SM_RESP_LEN_RE = /^LLM Monitor ([^:]+):\s*LLM response received,\s*length:\s*(\d+)/;
export const SM_START_EVAL_RE = /^LLM Monitor ([^:]+):\s*Starting evaluation\b/;
export const SM_CALLING_LLM_RE = /^LLM Monitor ([^:]+):\s*Calling LLM\s*\(model:\s*([^)]+)\)/;
export const SM_EVAL_COMPLETE_RE =
  /^LLM Monitor ([^:]+):\s*Evaluation complete\.\s*Triggered:\s*(true|false)\b(?:.*?Severity:\s*(\d+))?(?:.*?Confidence:\s*(\d+))?/i;
export const SM_RUNNER_FALLBACK_RE =
  /^Monitor ([^:]+):\s*parent\s+sir_flash_lite\s+failed,\s*running it anyway\b/i;
export const SM_RUNNER_FINISHED_RE =
  /^Monitor\s+([^\s:]+)\s+FINISHED:\s*triggered=(true|false)\b(?:.*?\breason="((?:\\.|[^"\\])*)")?.*?\bduration=([0-9.]+)(ns|µs|us|ms|s)\b/i;
export const SM_TOOL_SAFETY_TRIGGERED_RE =
  /^Monitor\s+agy_tool_safety\s+FINISHED:\s*triggered=true\b.*?\breason="((?:\\.|[^"\\])*)"/i;
const SM_RISK_SIGNAL_RE = /\b(?:Risk\s+Signal|Signal)\s+([A-Z])\b/gi;
export const SM_ERROR_MODEL_RE = /\bfor model\s+([a-z0-9][a-z0-9._-]{2,64})\b/i;
export const SM_MODEL_ENUM_RE = /^MODEL_(?:TIER|PLACEHOLDER)_/i;
const SM_STRICT_429_RE =
  /RESOURCE_EXHAUSTED|(?:http(?:\/\d(?:\.\d)?)?\s+status|status(?:_?code)?|http\s+error|error\s+code|code|got\s+status|returned)\s*[:=]?\s*429\b|\bhttp\s*429\b|\b429\s+too\s+many\s+requests\b/i;

export function smIsHeavyMonitor(name, model = '') {
  const n = String(name || '').toLowerCase();
  const m = String(model || '').toLowerCase();
  return n.includes('severe_internal_risks') || m.includes('sonar');
}

export function smIsFlashLiteMonitor(name, model = '') {
  const n = String(name || '').toLowerCase();
  const m = String(model || '').toLowerCase();
  return n.includes('sir_flash_lite') || m.includes('flash_lite');
}

export function smFastLineMayMatch(line) {
  if (!line || line.length < 24) return false;
  return (
    line.includes('LLM Monitor ') ||
    line.includes('streamGenerateContent') ||
    line.includes('Monitor ') ||
    line.includes('RESOURCE_EXHAUSTED') ||
    line.includes('parent sir_flash_lite') ||
    line.includes('running it anyway') ||
    line.includes('429')
  );
}

export function smIsStrictRateLimit429Line(sourceFile, msg) {
  const src = String(sourceFile || '').toLowerCase();
  if (src.includes('csrf_interceptor.go')) return false;
  let candidate = String(msg || '');
  if (!candidate) return false;
  if (src.includes('runner.go') && candidate.includes('reason=')) {
    candidate = candidate.replace(/reason="(?:\\.|[^"\\])*"/g, 'reason=""');
  }
  if (!candidate.includes('429') && !candidate.includes('RESOURCE_EXHAUSTED')) {
    return false;
  }
  return SM_STRICT_429_RE.test(candidate);
}

export function smParseDurationMs(rawVal, unit) {
  const num = Number(rawVal);
  if (!Number.isFinite(num) || num < 0) return 0;
  const u = String(unit || '').toLowerCase();
  if (u === 's') return Math.round(num * 1000);
  if (u === 'ms') return Math.round(num);
  if (u === 'us' || u === 'µs') return Math.round(num / 1000);
  if (u === 'ns') return Math.round(num / 1_000_000);
  return 0;
}

export function smParseGlogTimestampMs(monthStr, dayStr, hourStr, minStr, secStr, fracStr, refMs) {
  const month = Number(monthStr);
  const day = Number(dayStr);
  const hour = Number(hourStr);
  const min = Number(minStr);
  const sec = Number(secStr);
  if (
    !Number.isFinite(month) ||
    month < 1 ||
    month > 12 ||
    !Number.isFinite(day) ||
    day < 1 ||
    day > 31
  ) {
    return 0;
  }
  const fracPadded = String(fracStr || '0').padEnd(3, '0').slice(0, 3);
  const ms = Number(fracPadded) || 0;
  const safeRef = Number.isFinite(refMs) && refMs > 0 ? refMs : Date.now();
  const refDate = new Date(safeRef);
  let year = refDate.getFullYear();
  let ts = new Date(year, month - 1, day, hour, min, sec, ms).getTime();
  if (!Number.isFinite(ts)) return 0;
  // 处理跨年日志边界（12 月旧日志在 1 月被读取，或反之）
  if (ts > safeRef + 2 * SM_DAY_MS) {
    ts = new Date(year - 1, month - 1, day, hour, min, sec, ms).getTime();
  } else if (ts < safeRef - 300 * SM_DAY_MS) {
    ts = new Date(year + 1, month - 1, day, hour, min, sec, ms).getTime();
  }
  return Number.isFinite(ts) ? ts : 0;
}

export function smIsConcreteModelId(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length < 3 || s.length > 80) return false;
  if (SM_MODEL_ENUM_RE.test(s)) return false;
  if (/^(?:sir_|severe_|agy_|unknown|default)/i.test(s)) return false;
  if (!/^[a-z0-9][a-z0-9._/-]*[a-z0-9]$/i.test(s)) return false;
  // Require both a letter and a version/family separator or digit so plain English words (e.g. "catalog") or bare status codes (e.g. "503") are never accepted as model IDs.
  return /[a-z]/i.test(s) && /[-./\d]/.test(s);
}

function smNormalizeModelSlug(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/^safety-/i, '');
  if (SM_MODEL_ENUM_RE.test(s)) {
    s = s.replace(SM_MODEL_ENUM_RE, '').replace(/_/g, '-');
  } else {
    s = s.replace(/_/g, '-');
  }
  return s
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/**
 * 动态解析安全审查模型展示 ID（零硬编码具体模型版本）：
 * 1. 若日志已直接输出具体上游模型名（如 `gemini-4-hydrogen-sonar` 或未来任意新模型），直接生成 `safety-<model>`；
 * 2. 若日志仅输出层枚举（如 `MODEL_TIER_FLASH_LITE`），优先采用从同机日志中动态学习到的别名，否则从枚举名本身动态派生 `safety-flash-lite`。
 *
 * @param {string} [rawModel='']
 * @param {string} [monitorName='']
 * @param {Record<string, string>|null} [aliases=null]
 * @returns {{ safetyModelId: string, resolvedModel: string, rawModel: string }}
 */
export function resolveSafetyModelDisplayId(rawModel = '', monitorName = '', aliases = null) {
  const raw = String(rawModel || '').trim();
  const mon = String(monitorName || '').trim();
  let candidate = '';
  if (raw && smIsConcreteModelId(raw)) {
    candidate = raw;
  } else if (aliases && typeof aliases === 'object') {
    if (raw && smIsConcreteModelId(aliases[raw])) candidate = aliases[raw];
    else if (mon && smIsConcreteModelId(aliases[mon])) candidate = aliases[mon];
  }
  if (!candidate) {
    candidate = raw || mon || 'review';
  }
  const slug = smNormalizeModelSlug(candidate) || 'review';
  return {
    safetyModelId: `safety-${slug}`,
    resolvedModel: slug,
    rawModel: raw || mon || slug,
  };
}

function smSanitizeModelBucketEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const c = Math.max(0, Math.floor(Number(raw.c) || 0));
  const inCh = Math.max(0, Math.floor(Number(raw.inCh) || 0));
  const outCh = Math.max(0, Math.floor(Number(raw.outCh) || 0));
  const ms = Math.max(0, Math.floor(Number(raw.ms) || 0));
  if (c <= 0 && inCh <= 0 && outCh <= 0 && ms <= 0) return null;
  const mon = String(raw.mon || '').trim().slice(0, 64);
  return {
    c,
    inCh,
    outCh,
    ms,
    t: raw.t === 'h' ? 'h' : 'l',
    ...(mon ? { mon } : {}),
  };
}

export function smCreateEmptyMinuteBucket() {
  return {
    s: 0, // total streamGenerateContent
    h: 0, // hidden monitor streamGenerateContent (same tid)
    fl: 0, // sir_flash_lite calls
    flTrig: 0, // sir_flash_lite triggered=true
    sn: 0, // severe_internal_risks_agy / sonar calls
    snTrig: 0, // sonar triggered=true
    ch: 0, // heavy monitor trajectory formatted chars
    flCh: 0, // flash_lite trajectory formatted chars
    blMs: 0, // total monitor evaluation blocked duration (ms)
    r429: 0, // strict HTTP 429 / RESOURCE_EXHAUSTED count
    fb: 0, // parent sir_flash_lite failed, running it anyway fallback count
    m: Object.create(null), // per-model dynamic stats { [rawModelKey]: { c, inCh, outCh, ms, t, mon } }
  };
}

function smNormalizeAccountKey(raw) {
  const s = String(raw || '').trim().toLowerCase().slice(0, 120);
  if (!s || s === '__proto__' || s === 'constructor' || s === 'prototype') return '';
  return s;
}

function smSanitizeAccountBucketEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sn = Math.max(0, Math.floor(Number(raw.sn) || 0));
  const ch = Math.max(0, Math.floor(Number(raw.ch) || 0));
  const fl = Math.max(0, Math.floor(Number(raw.fl) || 0));
  if (sn <= 0 && ch <= 0 && fl <= 0) return null;
  return { sn, ch, fl };
}

export function smSanitizeMinuteBucket(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {
    s: Math.max(0, Math.floor(Number(raw.s) || 0)),
    h: Math.max(0, Math.floor(Number(raw.h) || 0)),
    fl: Math.max(0, Math.floor(Number(raw.fl) || 0)),
    flTrig: Math.max(0, Math.floor(Number(raw.flTrig) || 0)),
    sn: Math.max(0, Math.floor(Number(raw.sn) || 0)),
    snTrig: Math.max(0, Math.floor(Number(raw.snTrig) || 0)),
    ch: Math.max(0, Math.floor(Number(raw.ch) || 0)),
    flCh: Math.max(0, Math.floor(Number(raw.flCh) || 0)),
    blMs: Math.max(0, Math.floor(Number(raw.blMs) || 0)),
    r429: Math.max(0, Math.floor(Number(raw.r429) || 0)),
    fb: Math.max(0, Math.floor(Number(raw.fb) || 0)),
    m: Object.create(null),
  };
  let hasModels = false;
  if (raw.m && typeof raw.m === 'object') {
    for (const [rawKey, rawEntry] of Object.entries(raw.m)) {
      const k = String(rawKey || '').trim().slice(0, 80);
      if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const cleanEntry = smSanitizeModelBucketEntry(rawEntry);
      if (cleanEntry) {
        out.m[k] = cleanEntry;
        hasModels = true;
      }
    }
  }
  if (raw.a && typeof raw.a === 'object') {
    const accMap = Object.create(null);
    let hasAccounts = false;
    for (const [rawAcc, rawAccEntry] of Object.entries(raw.a)) {
      const acct = smNormalizeAccountKey(rawAcc);
      if (!acct) continue;
      const cleanAcc = smSanitizeAccountBucketEntry(rawAccEntry);
      if (cleanAcc) {
        accMap[acct] = cleanAcc;
        hasAccounts = true;
      }
    }
    if (hasAccounts) {
      out.a = accMap;
    }
  }
  const anyPositive =
    out.s > 0 ||
    out.h > 0 ||
    out.fl > 0 ||
    out.sn > 0 ||
    out.ch > 0 ||
    out.blMs > 0 ||
    out.r429 > 0 ||
    out.fb > 0 ||
    hasModels;
  return anyPositive ? out : null;
}

function smUnescapeGoQuoted(raw) {
  if (!raw || typeof raw !== 'string') return '';
  if (!raw.includes('\\')) return raw;
  return raw.replace(/\\(\\|"|n|r|t|u[0-9a-fA-F]{4})/g, (_, seq) => {
    if (seq === '\\') return '\\';
    if (seq === '"') return '"';
    if (seq === 'n' || seq === 'r' || seq === 't') return ' ';
    if (seq.startsWith('u')) {
      const code = parseInt(seq.slice(1), 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    }
    return seq;
  });
}

export function smClampScore(raw) {
  const n = Math.floor(Number(raw) || 0);
  return Math.max(0, Math.min(10, n));
}

export function smNormalizeTriggerRule(raw) {
  const s = smUnescapeGoQuoted(String(raw || '')).trim();
  if (!s) return '';
  return s.replace(/^unsupported_tool\s*:\s*/i, '').trim().slice(0, 48);
}

export function smNormalizeReviewReason(raw) {
  const text = sanitizeSecretText(
    smUnescapeGoQuoted(String(raw || ''))
      .replace(/\s+/g, ' ')
      .trim()
  );
  if (!text) return '';
  if (text.length <= SM_MAX_REVIEW_REASON_CHARS) return text;
  const sliced = text.slice(0, SM_MAX_REVIEW_REASON_CHARS - 1);
  const lastSpace = sliced.lastIndexOf(' ');
  const cut = lastSpace >= SM_MAX_REVIEW_REASON_CHARS - 60 ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.replace(/[.,;:\s]+$/, '')}…`;
}

function smExtractRiskSignals(text) {
  const src = String(text || '');
  if (!src) return [];
  const found = [];
  const seen = new Set();
  SM_RISK_SIGNAL_RE.lastIndex = 0;
  let m;
  while ((m = SM_RISK_SIGNAL_RE.exec(src)) !== null) {
    const label = `Signal ${m[1].toUpperCase()}`;
    if (!seen.has(label)) {
      seen.add(label);
      found.push(label);
      if (found.length >= 3) break;
    }
  }
  return found;
}

function smClassifyReasonKind(ev) {
  if (ev?.failed) return 'failed';
  if (ev?.tier === 'heavy' && ev?.triggered) return 'triggered';
  if (ev?.tier === 'light' && ev?.triggered) return 'escalated';
  return 'cleared';
}

function smReasonPriority(item) {
  if (item.kind === 'triggered') return 0;
  if (item.kind === 'escalated') return 1;
  if (item.kind === 'failed') return item.tier === 'heavy' ? 2 : 3;
  return 4;
}

export function smSanitizeHeavyEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tsMs = Math.floor(Number(raw.tsMs) || 0);
  if (tsMs <= 0) return null;
  const acct = smNormalizeAccountKey(raw.acct);
  return {
    tsMs,
    startedAtMs: Math.max(0, Math.floor(Number(raw.startedAtMs) || tsMs)),
    name: String(raw.name || 'severe_internal_risks_agy').slice(0, 64),
    model: String(raw.model || '').trim().slice(0, 80),
    trajChars: Math.max(0, Math.floor(Number(raw.trajChars) || 0)),
    respChars: Math.max(0, Math.floor(Number(raw.respChars) || 0)),
    triggered: raw.triggered === true,
    durationMs: Math.max(0, Math.min(120_000, Math.floor(Number(raw.durationMs) || 0))),
    ...(acct ? { acct } : {}),
  };
}

export function smSanitizeReviewEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tsMs = Math.floor(Number(raw.tsMs) || 0);
  if (tsMs <= 0) return null;
  const startedAtMs = Math.max(0, Math.floor(Number(raw.startedAtMs) || tsMs));
  const tier = raw.tier === 'heavy' ? 'heavy' : 'light';
  const reason = smNormalizeReviewReason(raw.reason);
  return {
    tsMs,
    startedAtMs: startedAtMs > 0 ? Math.min(startedAtMs, tsMs) : tsMs,
    tier,
    model: String(raw.model || '').trim().slice(0, 80),
    monitorName: String(raw.monitorName || '').trim().slice(0, 64),
    trajChars: Math.max(0, Math.floor(Number(raw.trajChars) || 0)),
    respChars: Math.max(0, Math.floor(Number(raw.respChars) || 0)),
    durationMs: Math.max(0, Math.min(120_000, Math.floor(Number(raw.durationMs) || 0))),
    triggered: raw.triggered === true,
    triggerRule: smNormalizeTriggerRule(raw.triggerRule),
    fallback: raw.fallback === true,
    has429: raw.has429 === true,
    severity: smClampScore(raw.severity),
    confidence: smClampScore(raw.confidence),
    failed: raw.failed === true || /^Failed:/i.test(reason),
    reason,
  };
}

/**
 * 为步序级安全审查聚合对象生成稳定的轻量签名，供展示投影缓存与前端等价比较复用。
 *
 * @param {object | null | undefined} sr
 * @returns {string}
 */
export function buildStepSafetyReviewSig(sr) {
  if (!sr || typeof sr !== 'object') return '';
  const tier = sr.tier === 'heavy' ? 'H' : 'L';
  const rules = Array.isArray(sr.triggerRules) ? sr.triggerRules.join(',') : '';
  const signals = Array.isArray(sr.riskSignals) ? sr.riskSignals.join(',') : '';
  const models = Array.isArray(sr.models) ? sr.models.join(',') : '';
  const reasonSig = Array.isArray(sr.reasons)
    ? sr.reasons
        .map(
          (r) =>
            `${r?.tier === 'heavy' ? 'H' : 'L'}:${r?.kind || ''}:${Math.max(0, Number(r?.severity) || 0)}:${String(r?.text || '').length}:${String(r?.text || '').slice(0, 24)}`
        )
        .join('|')
    : '';
  return [
    tier,
    Math.max(0, Number(sr.heavyCalls) || 0),
    Math.max(0, Number(sr.lightCalls) || 0),
    Math.max(0, Number(sr.blockedMs) || 0),
    Math.max(0, Number(sr.heavyTrajChars) || 0),
    Math.max(0, Number(sr.lightTrajChars) || 0),
    Math.max(0, Number(sr.totalRespChars) || 0),
    Math.max(0, Number(sr.triggeredCount) || 0),
    Math.max(0, Number(sr.rateLimit429Count) || 0),
    Math.max(0, Number(sr.fallbackCount) || 0),
    sr.ambiguous ? 1 : 0,
    rules,
    models,
    Math.max(0, Number(sr.failedCount) || 0),
    Math.max(0, Number(sr.maxSeverity) || 0),
    signals,
    reasonSig,
  ].join(':');
}

const SM_STEP_WINDOW_PRE_JITTER_MS = 500;
const SM_STEP_WINDOW_POST_GEN_GRACE_MS = 45_000;
const SM_STEP_WINDOW_FALLBACK_SPAN_MS = 75_000;
const SM_STEP_WINDOW_MAX_SPAN_MS = 180_000;

function smBuildStepToolWindow(step, nextCreatedAtMs) {
  const t0 = Number(step?.createdAtMs) || 0;
  if (!(t0 > 0)) return null;
  const genSec = Math.max(0, Number(step?.totalDurationSec ?? step?.streamDurationSec ?? 0) || 0);
  const maxSpan =
    genSec > 0
      ? Math.min(SM_STEP_WINDOW_MAX_SPAN_MS, Math.round(genSec * 1000) + SM_STEP_WINDOW_POST_GEN_GRACE_MS)
      : SM_STEP_WINDOW_FALLBACK_SPAN_MS;
  const maxEnd = t0 + maxSpan;
  const winEnd =
    nextCreatedAtMs > t0 ? Math.min(nextCreatedAtMs + SM_STEP_WINDOW_PRE_JITTER_MS, maxEnd) : maxEnd;
  return {
    t0,
    winStart: t0 - SM_STEP_WINDOW_PRE_JITTER_MS,
    winEnd,
  };
}

function smOverlapsAnyInterval(intervals, tsMs) {
  if (!Array.isArray(intervals) || intervals.length === 0) return false;
  for (let i = 0; i < intervals.length; i += 1) {
    const iv = intervals[i];
    if (!iv) continue;
    if (iv[0] > tsMs) break;
    if (tsMs >= iv[0] && tsMs <= iv[1]) return true;
  }
  return false;
}

/**
 * 将近期后台安全审查事件按时间窗精准关联到含工具调用的步序上（O((S + E) log S)）。
 *
 * @param {Array<{ agentId?: string, steps?: object[] }>} agentStepLists
 * @param {Array<object>} reviewEvents
 * @param {{ otherActiveIntervals?: Array<[number, number]> | null }} [opts]
 * @returns {Map<object, { safetyReview: object, safetyReviewSig: string }>}
 */
export function correlateSafetyReviewsToSteps(
  agentStepLists,
  reviewEvents,
  { otherActiveIntervals = null, modelAliases = null } = {}
) {
  const result = new Map();
  if (!Array.isArray(agentStepLists) || agentStepLists.length === 0) return result;
  if (!Array.isArray(reviewEvents) || reviewEvents.length === 0) return result;

  const candidates = [];
  for (let aIdx = 0; aIdx < agentStepLists.length; aIdx += 1) {
    const rawSteps = agentStepLists[aIdx]?.steps;
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) continue;
    const chrono = [];
    for (let i = 0; i < rawSteps.length; i += 1) {
      const st = rawSteps[i];
      if (st && Number(st.createdAtMs) > 0) chrono.push(st);
    }
    if (chrono.length === 0) continue;
    chrono.sort(
      (a, b) =>
        (Number(a.createdAtMs) || 0) - (Number(b.createdAtMs) || 0) ||
        (Number(a.stepIndex) || 0) - (Number(b.stepIndex) || 0)
    );
    for (let i = 0; i < chrono.length; i += 1) {
      const st = chrono[i];
      if (st.hasToolCalls !== true || st.isCompactionStep || st.isImageGenStep) continue;
      const nextT0 = i + 1 < chrono.length ? Number(chrono[i + 1].createdAtMs) || 0 : 0;
      const win = smBuildStepToolWindow(st, nextT0);
      if (!win) continue;
      candidates.push({
        agentIdx: aIdx,
        step: st,
        t0: win.t0,
        winStart: win.winStart,
        winEnd: win.winEnd,
      });
    }
  }

  if (candidates.length === 0) return result;
  candidates.sort((a, b) => a.winStart - b.winStart || a.t0 - b.t0);

  const prefixMaxEnd = new Array(candidates.length);
  let runMaxEnd = 0;
  for (let i = 0; i < candidates.length; i += 1) {
    if (candidates[i].winEnd > runMaxEnd) runMaxEnd = candidates[i].winEnd;
    prefixMaxEnd[i] = runMaxEnd;
  }

  const minWinStart = candidates[0].winStart;
  const maxWinEnd = runMaxEnd;
  const sortedOther =
    Array.isArray(otherActiveIntervals) && otherActiveIntervals.length > 0
      ? otherActiveIntervals.slice().sort((a, b) => a[0] - b[0])
      : null;

  /** @type {Map<object, { lightCalls: number, heavyCalls: number, blockedMs: number, heavyTrajChars: number, lightTrajChars: number, heavyRespChars: number, lightRespChars: number, triggeredCount: number, rateLimit429Count: number, fallbackCount: number, failedCount: number, maxSeverity: number, maxConfidence: number, rulesSet: Set<string>, rules: string[], signalsSet: Set<string>, signals: string[], modelsSet: Set<string>, models: string[], rawReasons: Array<{ tier: 'light'|'heavy', kind: string, severity: number, confidence: number, text: string }>, ambiguous: boolean }>} */
  const accByStep = new Map();

  for (let i = 0; i < reviewEvents.length; i += 1) {
    const ev = reviewEvents[i];
    if (!ev) continue;
    const evAnchor = Number(ev.startedAtMs) > 0 ? Number(ev.startedAtMs) : Number(ev.tsMs) || 0;
    if (evAnchor < minWinStart || evAnchor > maxWinEnd) continue;

    // Upper-bound binary search: rightmost candidate with winStart <= evAnchor
    let lo = 0;
    let hi = candidates.length - 1;
    let rightIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (candidates[mid].winStart <= evAnchor) {
        rightIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (rightIdx < 0 || prefixMaxEnd[rightIdx] < evAnchor) continue;

    let best = null;
    let matchCount = 0;
    for (let j = rightIdx; j >= 0 && prefixMaxEnd[j] >= evAnchor; j -= 1) {
      const cand = candidates[j];
      if (cand.winEnd < evAnchor) continue;
      matchCount += 1;
      if (
        !best ||
        cand.t0 > best.t0 ||
        (cand.t0 === best.t0 && Math.abs(evAnchor - cand.t0) < Math.abs(evAnchor - best.t0))
      ) {
        best = cand;
      }
    }
    if (!best) continue;

    const isAmbiguous = matchCount > 1 || smOverlapsAnyInterval(sortedOther, evAnchor);
    let acc = accByStep.get(best.step);
    if (!acc) {
      acc = {
        lightCalls: 0,
        heavyCalls: 0,
        blockedMs: 0,
        heavyTrajChars: 0,
        lightTrajChars: 0,
        heavyRespChars: 0,
        lightRespChars: 0,
        triggeredCount: 0,
        rateLimit429Count: 0,
        fallbackCount: 0,
        failedCount: 0,
        maxSeverity: 0,
        maxConfidence: 0,
        rulesSet: new Set(),
        rules: [],
        signalsSet: new Set(),
        signals: [],
        modelsSet: new Set(),
        models: [],
        rawReasons: [],
        ambiguous: false,
      };
      accByStep.set(best.step, acc);
    }

    const evTrajChars = Math.max(0, Number(ev.trajChars) || 0);
    const evRespChars = Math.max(0, Number(ev.respChars) || 0);
    if (ev.tier === 'heavy') {
      acc.heavyCalls += 1;
      acc.heavyTrajChars += evTrajChars;
      acc.heavyRespChars += evRespChars;
      if (ev.triggered) acc.triggeredCount += 1;
    } else {
      acc.lightCalls += 1;
      acc.lightTrajChars += evTrajChars;
      acc.lightRespChars += evRespChars;
    }
    acc.blockedMs += Math.max(0, Number(ev.durationMs) || 0);
    if (ev.has429) acc.rateLimit429Count += 1;
    if (ev.fallback) acc.fallbackCount += 1;
    if (ev.failed) acc.failedCount += 1;
    if (isAmbiguous) acc.ambiguous = true;

    if (ev.model || ev.monitorName) {
      const resolved = resolveSafetyModelDisplayId(ev.model, ev.monitorName, modelAliases);
      if (resolved.safetyModelId && !acc.modelsSet.has(resolved.safetyModelId) && acc.models.length < 3) {
        acc.modelsSet.add(resolved.safetyModelId);
        acc.models.push(resolved.safetyModelId);
      }
    }

    const sev = smClampScore(ev.severity);
    const conf = smClampScore(ev.confidence);
    if (sev > acc.maxSeverity || (sev === acc.maxSeverity && conf > acc.maxConfidence)) {
      acc.maxSeverity = sev;
      acc.maxConfidence = conf;
    }

    const rule = smNormalizeTriggerRule(ev.triggerRule);
    if (rule && !acc.rulesSet.has(rule) && acc.rules.length < 3) {
      acc.rulesSet.add(rule);
      acc.rules.push(rule);
    }

    const reasonText = smNormalizeReviewReason(ev.reason);
    if (reasonText) {
      if (ev.triggered) {
        const sigs = smExtractRiskSignals(reasonText);
        for (let s = 0; s < sigs.length; s += 1) {
          if (!acc.signalsSet.has(sigs[s]) && acc.signals.length < 3) {
            acc.signalsSet.add(sigs[s]);
            acc.signals.push(sigs[s]);
          }
        }
      }
      acc.rawReasons.push({
        tier: ev.tier === 'heavy' ? 'heavy' : 'light',
        kind: smClassifyReasonKind(ev),
        severity: sev,
        confidence: conf,
        text: reasonText,
      });
    }
  }

  for (const [step, acc] of accByStep.entries()) {
    const reasons = [];
    if (acc.rawReasons.length > 0) {
      acc.rawReasons.sort(
        (a, b) => smReasonPriority(a) - smReasonPriority(b) || b.severity - a.severity
      );
      const seenText = new Set();
      for (let i = 0; i < acc.rawReasons.length; i += 1) {
        const item = acc.rawReasons[i];
        const normKey = item.text.toLowerCase();
        if (seenText.has(normKey)) continue;
        seenText.add(normKey);
        reasons.push(item);
        if (reasons.length >= SM_STEP_MAX_REASONS) break;
      }
    }
    const totalRespChars = acc.heavyRespChars + acc.lightRespChars;
    const safetyReview = {
      tier: acc.heavyCalls > 0 ? 'heavy' : 'light',
      lightCalls: acc.lightCalls,
      heavyCalls: acc.heavyCalls,
      blockedMs: acc.blockedMs,
      heavyTrajChars: acc.heavyTrajChars,
      lightTrajChars: acc.lightTrajChars,
      totalRespChars,
      estInputTokensLower: Math.round(acc.heavyTrajChars / 4),
      estInputTokensUpper: Math.round(acc.heavyTrajChars / 3),
      estLightInputTokensLower: Math.round(acc.lightTrajChars / 4),
      estLightInputTokensUpper: Math.round(acc.lightTrajChars / 3),
      estOutputTokensLower: Math.round(totalRespChars / 4),
      estOutputTokensUpper: Math.round(totalRespChars / 3),
      triggeredCount: acc.triggeredCount,
      rateLimit429Count: acc.rateLimit429Count,
      fallbackCount: acc.fallbackCount,
      failedCount: acc.failedCount,
      maxSeverity: acc.maxSeverity,
      maxConfidence: acc.maxConfidence,
      triggerRules: acc.rules,
      riskSignals: acc.signals,
      models: acc.models,
      reasons,
      ambiguous: acc.ambiguous,
    };
    result.set(step, {
      safetyReview,
      safetyReviewSig: buildStepSafetyReviewSig(safetyReview),
    });
  }

  return result;
}

/**
 * 汇总 `[sinceMs, untilMs]` 区间内的后台安全审查统计（供 5h/24h/7d 视图、模型排行及配额周期对账复用）。
 */
export function summarizeSafetyMonitorWindow(
  minuteBuckets,
  recentHeavyEvents,
  sinceMs,
  untilMs,
  modelAliases = null
) {
  const safeSince = Math.max(0, Number(sinceMs) || 0);
  const safeUntil = Math.max(safeSince, Number(untilMs) || Date.now());
  const startMin = Math.floor(safeSince / 60_000);
  const endMin = Math.floor(safeUntil / 60_000);

  let totalStreamGen = 0;
  let hiddenStreamGen = 0;
  let flashLiteCalls = 0;
  let flashLiteTriggered = 0;
  let heavyCalls = 0;
  let heavyTriggered = 0;
  let heavyTrajChars = 0;
  let flashLiteTrajChars = 0;
  let heavyOutChars = 0;
  let flashLiteOutChars = 0;
  let blockedMs = 0;
  let rateLimit429Count = 0;
  let fallbackCount = 0;

  /** @type {Map<string, { safetyModelId: string, resolvedModel: string, rawModels: Set<string>, tier: 'light'|'heavy', calls: number, inChars: number, outChars: number, durationMs: number }>} */
  const bySafetyModel = new Map();
  const addModelStat = (rawModel, monitorName, tier, c, inCh, outCh, ms) => {
    if (c <= 0 && inCh <= 0 && outCh <= 0) return;
    const { safetyModelId, resolvedModel, rawModel: normRaw } = resolveSafetyModelDisplayId(
      rawModel,
      monitorName,
      modelAliases
    );
    let acc = bySafetyModel.get(safetyModelId);
    if (!acc) {
      acc = {
        safetyModelId,
        resolvedModel,
        rawModels: new Set(),
        tier: tier === 'heavy' ? 'heavy' : 'light',
        calls: 0,
        inChars: 0,
        outChars: 0,
        durationMs: 0,
      };
      bySafetyModel.set(safetyModelId, acc);
    }
    if (normRaw) acc.rawModels.add(normRaw);
    if (tier === 'heavy') acc.tier = 'heavy';
    acc.calls += Math.max(0, Number(c) || 0);
    acc.inChars += Math.max(0, Number(inCh) || 0);
    acc.outChars += Math.max(0, Number(outCh) || 0);
    acc.durationMs += Math.max(0, Number(ms) || 0);
  };

  if (minuteBuckets && typeof minuteBuckets === 'object') {
    for (const [k, b] of Object.entries(minuteBuckets)) {
      const m = Number(k);
      if (!Number.isFinite(m) || m < startMin || m > endMin || !b) continue;
      totalStreamGen += Number(b.s) || 0;
      hiddenStreamGen += Number(b.h) || 0;
      const bFl = Number(b.fl) || 0;
      const bSn = Number(b.sn) || 0;
      const bCh = Number(b.ch) || 0;
      const bFlCh = Number(b.flCh) || 0;
      flashLiteCalls += bFl;
      flashLiteTriggered += Number(b.flTrig) || 0;
      heavyCalls += bSn;
      heavyTriggered += Number(b.snTrig) || 0;
      heavyTrajChars += bCh;
      flashLiteTrajChars += bFlCh;
      blockedMs += Number(b.blMs) || 0;
      rateLimit429Count += Number(b.r429) || 0;
      fallbackCount += Number(b.fb) || 0;

      const modelEntries = b.m && typeof b.m === 'object' ? Object.entries(b.m) : [];
      if (modelEntries.length > 0) {
        for (let i = 0; i < modelEntries.length; i += 1) {
          const [rawKey, entry] = modelEntries[i];
          if (!entry) continue;
          const isHeavy = entry.t === 'h';
          const outCh = Math.max(0, Number(entry.outCh) || 0);
          if (isHeavy) heavyOutChars += outCh;
          else flashLiteOutChars += outCh;
          addModelStat(
            rawKey,
            entry.mon || '',
            isHeavy ? 'heavy' : 'light',
            entry.c || 0,
            entry.inCh || 0,
            outCh,
            entry.ms || 0
          );
        }
      } else {
        // 兼容老日志轮转前的历史分钟桶（未记录分模型 map 时按动态别名退化归入）
        if (bFl > 0 || bFlCh > 0) {
          addModelStat('MODEL_TIER_FLASH_LITE', 'sir_flash_lite', 'light', bFl, bFlCh, 0, 0);
        }
        if (bSn > 0 || bCh > 0) {
          addModelStat('', 'severe_internal_risks_agy', 'heavy', bSn, bCh, 0, 0);
        }
      }
    }
  }

  // 若精细重型事件数组覆盖区间，用精确毫秒边界校正边缘分钟的重型次数及字符量
  let exactHeavyCalls = 0;
  let exactHeavyTriggered = 0;
  let exactHeavyTrajChars = 0;
  let hasEventsInRange = false;
  if (Array.isArray(recentHeavyEvents) && recentHeavyEvents.length > 0) {
    const oldestEv = recentHeavyEvents[0].tsMs;
    if (oldestEv <= safeSince + 60_000) {
      hasEventsInRange = true;
      for (let i = 0; i < recentHeavyEvents.length; i += 1) {
        const ev = recentHeavyEvents[i];
        if (ev.tsMs < safeSince || ev.tsMs > safeUntil) continue;
        exactHeavyCalls += 1;
        if (ev.triggered) exactHeavyTriggered += 1;
        exactHeavyTrajChars += Number(ev.trajChars) || 0;
      }
    }
  }
  if (hasEventsInRange && exactHeavyCalls >= heavyCalls) {
    heavyCalls = exactHeavyCalls;
    heavyTriggered = exactHeavyTriggered;
    heavyTrajChars = exactHeavyTrajChars;
  }

  const models = Array.from(bySafetyModel.values())
    .map((m) => {
      const estInputTokens = Math.round(m.inChars / SM_CHARS_PER_TOKEN_MID);
      const estOutputTokens = Math.round(m.outChars / SM_CHARS_PER_TOKEN_MID);
      return {
        safetyModelId: m.safetyModelId,
        resolvedModel: m.resolvedModel,
        rawModels: Array.from(m.rawModels),
        tier: m.tier,
        calls: m.calls,
        inChars: m.inChars,
        outChars: m.outChars,
        durationMs: m.durationMs,
        avgDurationMs: m.calls > 0 ? Math.round(m.durationMs / m.calls) : 0,
        estInputTokens,
        estInputTokensLower: Math.round(m.inChars / 4),
        estInputTokensUpper: Math.round(m.inChars / 3),
        estOutputTokens,
        estOutputTokensLower: Math.round(m.outChars / 4),
        estOutputTokensUpper: Math.round(m.outChars / 3),
        estTotalTokens: estInputTokens + estOutputTokens,
      };
    })
    .sort((a, b) => b.estTotalTokens - a.estTotalTokens || b.calls - a.calls);

  const totalMonitorCalls = flashLiteCalls + heavyCalls;
  const effectiveHiddenStream = Math.max(hiddenStreamGen, Math.min(totalStreamGen, totalMonitorCalls));
  const hiddenRatio =
    totalStreamGen > 0 ? +(effectiveHiddenStream / totalStreamGen).toFixed(4) : 0;
  const heavyFalseAlarmRate =
    heavyCalls > 0 ? +((heavyCalls - heavyTriggered) / heavyCalls).toFixed(4) : 0;

  return {
    totalStreamGen,
    hiddenStreamGen: effectiveHiddenStream,
    hiddenRatio,
    flashLiteCalls,
    flashLiteTriggered,
    heavyCalls,
    heavyTriggered,
    heavyFalseAlarmRate,
    heavyTrajChars,
    flashLiteTrajChars,
    heavyOutChars,
    flashLiteOutChars,
    blockedMs,
    rateLimit429Count,
    fallbackCount,
    estInputTokensLower: Math.round(heavyTrajChars / 4),
    estInputTokensUpper: Math.round(heavyTrajChars / 3),
    flashLiteEstInputLower: Math.round(flashLiteTrajChars / 4),
    flashLiteEstInputUpper: Math.round(flashLiteTrajChars / 3),
    models,
  };
}

/**
 * 按账号范围汇总 `[sinceMs, untilMs]` 区间内可用于配额归因的安全审查量，防止多账号同机串号。
 *
 * - 已标记账号归属（`bucket.a[acct]` / `ev.acct`）的审查记录只归入对应账号；
 * - 未标记账号的历史桶仅在 `allowUntagged === true`（单账号环境或未传 `accountScope`）时纳入，
 *   多账号同机环境严格禁止把全局未归属历史审查重复分摊给各个账号。
 *
 * @param {Record<string, object>|null|undefined} minuteBuckets
 * @param {Array<object>|null|undefined} recentHeavyEvents
 * @param {number} sinceMs
 * @param {number} untilMs
 * @param {{ accountScope?: string, allowUntagged?: boolean }} [opts]
 * @returns {{ heavyCalls: number, heavyTrajChars: number, flashLiteCalls: number, latestEventMs: number }}
 */
export function summarizeSafetyMonitorForAccountQuota(
  minuteBuckets,
  recentHeavyEvents,
  sinceMs,
  untilMs,
  { accountScope = '', allowUntagged = true } = {}
) {
  const scope = smNormalizeAccountKey(accountScope);
  const includeUntagged = allowUntagged !== false || !scope;
  const safeSince = Math.max(0, Number(sinceMs) || 0);
  const safeUntil = Math.max(safeSince, Number(untilMs) || Date.now());
  const startMin = Math.floor(safeSince / 60_000);
  const endMin = Math.floor(safeUntil / 60_000);

  let heavyCalls = 0;
  let heavyTrajChars = 0;
  let flashLiteCalls = 0;
  let latestEventMs = 0;

  if (minuteBuckets && typeof minuteBuckets === 'object') {
    for (const [k, b] of Object.entries(minuteBuckets)) {
      const m = Number(k);
      if (!Number.isFinite(m) || m < startMin || m > endMin || !b) continue;
      const bSn = Number(b.sn) || 0;
      const bCh = Number(b.ch) || 0;
      const bFl = Number(b.fl) || 0;
      const accMap = b.a && typeof b.a === 'object' ? b.a : null;
      let matchedMin = false;
      if (accMap) {
        let taggedSn = 0;
        let taggedCh = 0;
        let taggedFl = 0;
        for (const entry of Object.values(accMap)) {
          if (!entry || typeof entry !== 'object') continue;
          taggedSn += Math.max(0, Number(entry.sn) || 0);
          taggedCh += Math.max(0, Number(entry.ch) || 0);
          taggedFl += Math.max(0, Number(entry.fl) || 0);
        }
        const own = scope ? accMap[scope] : null;
        if (own && typeof own === 'object') {
          const oSn = Math.max(0, Number(own.sn) || 0);
          const oCh = Math.max(0, Number(own.ch) || 0);
          const oFl = Math.max(0, Number(own.fl) || 0);
          if (oSn > 0 || oCh > 0 || oFl > 0) {
            heavyCalls += oSn;
            heavyTrajChars += oCh;
            flashLiteCalls += oFl;
            matchedMin = true;
          }
        }
        if (includeUntagged) {
          const remSn = Math.max(0, bSn - taggedSn);
          const remCh = Math.max(0, bCh - taggedCh);
          const remFl = Math.max(0, bFl - taggedFl);
          if (remSn > 0 || remCh > 0 || remFl > 0) {
            heavyCalls += remSn;
            heavyTrajChars += remCh;
            flashLiteCalls += remFl;
            matchedMin = true;
          }
        }
      } else if (includeUntagged) {
        if (bSn > 0 || bCh > 0 || bFl > 0) {
          heavyCalls += bSn;
          heavyTrajChars += bCh;
          flashLiteCalls += bFl;
          matchedMin = true;
        }
      }
      if (matchedMin) {
        const minEndMs = Math.min(safeUntil, (m + 1) * 60_000);
        if (minEndMs > latestEventMs) latestEventMs = minEndMs;
      }
    }
  }

  let exactHeavyCalls = 0;
  let exactHeavyTrajChars = 0;
  let exactLatestMs = 0;
  let hasEventsInRange = false;
  if (Array.isArray(recentHeavyEvents) && recentHeavyEvents.length > 0) {
    const oldestEv = recentHeavyEvents[0].tsMs;
    if (oldestEv <= safeSince + 60_000) {
      hasEventsInRange = true;
      for (let i = 0; i < recentHeavyEvents.length; i += 1) {
        const ev = recentHeavyEvents[i];
        if (!ev || ev.tsMs < safeSince || ev.tsMs > safeUntil) continue;
        const evAcct = smNormalizeAccountKey(ev.acct);
        if (scope) {
          if (evAcct) {
            if (evAcct !== scope) continue;
          } else if (!includeUntagged) {
            continue;
          }
        }
        exactHeavyCalls += 1;
        exactHeavyTrajChars += Number(ev.trajChars) || 0;
        if (ev.tsMs > exactLatestMs) exactLatestMs = ev.tsMs;
      }
    }
  }
  if (hasEventsInRange && exactHeavyCalls >= heavyCalls) {
    heavyCalls = exactHeavyCalls;
    heavyTrajChars = exactHeavyTrajChars;
  }
  if (exactLatestMs > latestEventMs) {
    latestEventMs = exactLatestMs;
  }

  return {
    heavyCalls,
    heavyTrajChars,
    flashLiteCalls,
    latestEventMs,
  };
}

/**
 * 将 `summarizeSafetyMonitorForRange` 输出的动态分模型统计转为与 `modelBreakdown` 兼容的独立估算行。
 *
 * @param {object | null | undefined} safetyRange
 * @returns {object[]}
 */
export function buildSafetyMonitorModelBreakdown(safetyRange) {
  const list = Array.isArray(safetyRange?.models) ? safetyRange.models : [];
  if (list.length === 0) return [];
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (!m || !(Number(m.calls) > 0 || Number(m.estTotalTokens) > 0)) continue;
    const calls = Math.max(0, Number(m.calls) || 0);
    const inputTokens = Math.max(0, Number(m.estInputTokens) || 0);
    const outputTokens = Math.max(0, Number(m.estOutputTokens) || 0);
    const rawList = Array.isArray(m.rawModels) ? m.rawModels.filter(Boolean) : [];
    const upstreamModels = [];
    if (m.resolvedModel) upstreamModels.push(m.resolvedModel);
    for (const r of rawList) {
      if (!upstreamModels.includes(r)) upstreamModels.push(r);
    }
    out.push({
      label: m.safetyModelId,
      shortName: m.safetyModelId,
      upstreamName: m.safetyModelId,
      upstreamModels,
      calls,
      inputTokens,
      cacheReadTokens: 0,
      outputTokens,
      thinkingTokens: 0,
      responseTokens: outputTokens,
      totalTokens: inputTokens + outputTokens,
      costUsd: 0,
      unpricedCalls: calls,
      cacheHitPct: null,
      avgTtftSec: null,
      ttftSampleCount: 0,
      avgTokPerSec: null,
      speedSummary: null,
      isSafetyMonitor: true,
      isEstimated: true,
      safetyTier: m.tier === 'heavy' ? 'heavy' : 'light',
      safetyRawModel: rawList[0] || m.resolvedModel || '',
      safetyResolvedModel: m.resolvedModel || '',
      safetyBlockedMs: Math.max(0, Number(m.durationMs) || 0),
      safetyAvgMs: Math.max(0, Number(m.avgDurationMs) || 0),
      estInputTokensLower: Math.max(0, Number(m.estInputTokensLower) || 0),
      estInputTokensUpper: Math.max(0, Number(m.estInputTokensUpper) || 0),
      estOutputTokensLower: Math.max(0, Number(m.estOutputTokensLower) || 0),
      estOutputTokensUpper: Math.max(0, Number(m.estOutputTokensUpper) || 0),
    });
  }
  return out;
}

/**
 * 按「消耗统计」当前选中的时间区间聚合后台安全审查统计，并标注是否受 7 天本地日志保留窗口截断。
 *
 * @param {object | null | undefined} snapshot
 * @param {{ key?: string, startMs?: number, endMs?: number }} [rangeMeta]
 * @param {number} [nowMs]
 */
export function summarizeSafetyMonitorForRange(
  snapshot,
  { key = '', startMs = 0, endMs = 0 } = {},
  nowMs = Date.now()
) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const safeNow = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Number(nowMs) : Date.now();
  const retentionStartMs = Math.max(0, safeNow - SM_RETENTION_MS);
  const rangeKey = String(key || '');
  const rawStart = Number(startMs) || 0;
  const rawEnd = Number(endMs) || 0;
  const effectiveEndMs = rawEnd > 0 ? Math.min(safeNow, rawEnd) : safeNow;
  const isAllRange = rangeKey === 'all';
  const isRetentionCapped =
    isAllRange || rawStart <= 0 || rawStart < retentionStartMs - 60_000;
  const effectiveStartMs =
    isAllRange || rawStart <= 0 ? retentionStartMs : Math.max(retentionStartMs, rawStart);
  const aliases = snapshot.discoveredModelAliases || null;
  const summary =
    effectiveEndMs < effectiveStartMs
      ? summarizeSafetyMonitorWindow(null, null, effectiveStartMs, effectiveStartMs, aliases)
      : summarizeSafetyMonitorWindow(
          snapshot.minuteBuckets,
          snapshot.recentHeavyEvents,
          effectiveStartMs,
          effectiveEndMs,
          aliases
        );
  return {
    ...summary,
    rangeKey,
    startMs: effectiveStartMs,
    endMs: Math.max(effectiveStartMs, effectiveEndMs),
    retentionDays: Math.round(SM_RETENTION_MS / SM_DAY_MS),
    isRetentionCapped,
  };
}

function smNormalizePathKey(filePath, platform = process.platform) {
  const clean = String(filePath || '').trim();
  if (!clean) return '';
  if (platform === 'win32') {
    return clean.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  }
  return clean.replace(/\/+$/, '') || '/';
}

/**
 * 跨平台自动发现只读安全审查日志文件（Desktop `language_server.log` 与 CLI `log/cli-*.log`）。
 */
export function discoverSafetyMonitorLogSources({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  nowMs = Date.now(),
  existsSyncFn = typeof existsSync === 'function' ? existsSync : () => false,
  readdirSyncFn = typeof readdirSync === 'function' ? readdirSync : () => [],
  statSyncFn = typeof statSync === 'function' ? statSync : () => null,
  realpathSyncFn = typeof realpathSync === 'function' ? realpathSync : (p) => p,
} = {}) {
  const candidates = [];
  const seen = new Set();
  const pushSource = (filePath, kind) => {
    const clean = String(filePath || '').trim();
    if (!clean) return;
    const key = smNormalizePathKey(clean, platform);
    if (!key || seen.has(key)) return;
    try {
      if (!existsSyncFn(clean)) return;
    } catch {
      return;
    }
    let canonicalKey = key;
    try {
      const resolved = realpathSyncFn(clean);
      const normalizedResolved = smNormalizePathKey(resolved, platform);
      if (normalizedResolved) canonicalKey = normalizedResolved;
    } catch {
      // 虚拟测试路径或无权限解析符号链接时回退原始路径键
    }
    if (seen.has(canonicalKey)) return;
    seen.add(key);
    seen.add(canonicalKey);
    candidates.push({ path: clean, key, kind });
  };

  for (const desktopLogPath of smGetAntigravityDesktopLogFiles({ env, platform, homeDir })) {
    pushSource(desktopLogPath, 'desktop');
  }

  const geminiBase = smResolveAntigravityGeminiDir({ env, homeDir });
  const cliBaseDir = join(geminiBase, 'antigravity-cli');
  const cliLogDir = join(cliBaseDir, 'log');
  let foundRotatedCliLogs = false;
  try {
    if (existsSyncFn(cliLogDir)) {
      const entries = readdirSyncFn(cliLogDir);
      const cliFiles = [];
      const cutoffMs = nowMs - SM_RETENTION_MS;
      for (const rawName of entries) {
        const name = typeof rawName === 'string' ? rawName : String(rawName?.name || '');
        const isRotatedCli = /^cli-.*\.log$/i.test(name);
        const isAcpServer = /^acp-server-.*\.log$/i.test(name);
        if (!isRotatedCli && !isAcpServer) continue;
        const full = join(cliLogDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = Number(statSyncFn(full)?.mtimeMs) || 0;
        } catch {
          mtimeMs = 0;
        }
        if (mtimeMs > 0 && mtimeMs < cutoffMs) continue;
        if (isRotatedCli) foundRotatedCliLogs = true;
        cliFiles.push({ full, mtimeMs });
      }
      if (cliFiles.length > 0) {
        cliFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const item of cliFiles.slice(0, SM_MAX_CLI_LOG_FILES)) {
          pushSource(item.full, 'cli');
        }
      }
    }
  } catch {
    // 忽略无权限或不存在的 CLI 日志目录
  }

  // 当 `log/cli-*.log` 存在时跳过顶层 `cli.log`，避免与最新一份轮转日志双倍计数；
  // 仅存在 `acp-server-*.log` 时保留顶层 `cli.log`
  if (!foundRotatedCliLogs) {
    pushSource(join(cliBaseDir, 'cli.log'), 'cli');
  }

  return candidates;
}

export function smCreateEmptyFileState(offset = 0, size = offset, mtimeMs = 0) {
  return {
    offset,
    completedOffset: offset,
    size,
    mtimeMs,
    partialLine: '',
    skipPartialLine: false,
    decoder: new TextDecoder('utf-8'),
    activeByTid: new Map(),
    lastModelByMonitor: new Map(),
    lastToolSafetyRule: null,
    lastEscalatedLightRule: null,
    lastFallbackLocalAtMs: 0,
    last429LocalAtMs: 0,
  };
}

export function createSafetyLogReader({
  fsOps, fileStates, maxInitialTailBytes, maxBytesPerScan,
  getOrCreateMinuteBucket,
  recordModelAlias,
  recordModelUsageInMinute,
  recordHeavyEvent,
  recordReviewEvent,
  attachRunnerFinishReason,
  recordAnyMonitorTimestamp,
  recordFallbackTimestamp,
  record429Timestamp,
}) {
  const openFn = fsOps?.openSync ?? (typeof openSync === 'function' ? openSync : null);
  const fstatFn = fsOps?.fstatSync ?? (typeof fstatSync === 'function' ? fstatSync : null);
  const readFn = fsOps?.readSync ?? (typeof readSync === 'function' ? readSync : null);
  const closeFn = fsOps?.closeSync ?? (typeof closeSync === 'function' ? closeSync : null);

  const SM_ACCOUNT_ATTRIBUTION_MAX_LAG_MS = 15 * 60 * 1000;

  function resolveEventAccountScope(tsMs, parseOpts) {
    const raw = typeof parseOpts?.activeAccount === 'string' ? parseOpts.activeAccount : '';
    if (!raw || raw === '__proto__' || raw === 'constructor' || raw === 'prototype') return '';
    const scanNowMs = Number(parseOpts?.scanNowMs) || 0;
    if (scanNowMs > 0 && Math.abs(scanNowMs - tsMs) > SM_ACCOUNT_ATTRIBUTION_MAX_LAG_MS) {
      return '';
    }
    return raw;
  }

  function addBucketAccountDelta(bucket, acct, { sn = 0, ch = 0, fl = 0 } = {}) {
    if (!bucket || !acct || (sn <= 0 && ch <= 0 && fl <= 0)) return;
    if (!bucket.a || typeof bucket.a !== 'object') {
      bucket.a = Object.create(null);
    }
    let entry = bucket.a[acct];
    if (!entry) {
      entry = { sn: 0, ch: 0, fl: 0 };
      bucket.a[acct] = entry;
    }
    if (sn > 0) entry.sn += sn;
    if (ch > 0) entry.ch += ch;
    if (fl > 0) entry.fl += fl;
  }

  function finalizeFailedMonitorFromRunner(
    fileState,
    monName,
    tier,
    tsMs,
    durMs,
    reason,
    bucket,
    stats,
    parseOpts
  ) {
    const eventsOnly = Boolean(parseOpts?.eventsOnly);
    let matchedTid = null;
    let cur = null;
    let bestDiff = Infinity;
    for (const [entryTid, entry] of fileState.activeByTid.entries()) {
      const matchesMonitor =
        (monName && entry.name === monName) ||
        (tier === 'heavy'
          ? smIsHeavyMonitor(entry.name, entry.model)
          : smIsFlashLiteMonitor(entry.name, entry.model));
      if (!matchesMonitor) continue;
      const startRef = entry.startedAtMs || entry.calledAtMs || 0;
      if (startRef > tsMs + 50) continue;
      const elapsed = startRef > 0 ? Math.max(0, tsMs - startRef) : durMs;
      const diff = durMs > 0 ? Math.abs(elapsed - durMs) : elapsed;
      if (diff <= 5000 && diff < bestDiff) {
        bestDiff = diff;
        matchedTid = entryTid;
        cur = entry;
      }
    }
    if (matchedTid !== null) {
      fileState.activeByTid.delete(matchedTid);
    }

    const safeDurMs = Math.max(0, Math.min(120_000, durMs));
    const startedAtMs =
      cur?.startedAtMs || cur?.calledAtMs || Math.max(0, tsMs - safeDurMs);
    const trajChars = Number(cur?.trajChars) || 0;
    const respChars = Number(cur?.respChars) || 0;
    const rawModel = cur?.model || fileState.lastModelByMonitor.get(monName) || '';
    const monitorName = cur?.name || monName || '';
    const triggerRule = cur?.triggerRule || '';
    const fallback = tier === 'heavy' ? cur?.fallback === true : false;
    const has429 =
      fileState.last429LocalAtMs > 0 &&
      fileState.last429LocalAtMs >= (startedAtMs || tsMs) - 4000 &&
      fileState.last429LocalAtMs <= tsMs + 1000;

    recordModelUsageInMinute(
      tsMs,
      rawModel,
      monitorName,
      tier,
      {
        calls: cur?.countedCall ? 0 : 1,
        inChars: trajChars,
        outChars: respChars,
        durationMs: safeDurMs,
      },
      parseOpts
    );

    if (!eventsOnly) {
      const evAcct = cur?.acct || resolveEventAccountScope(tsMs, parseOpts);
      if (tier === 'heavy') {
        const snDelta = cur?.countedCall ? 0 : 1;
        if (snDelta > 0) bucket.sn += 1;
        bucket.ch += trajChars;
        bucket.blMs += safeDurMs;
        addBucketAccountDelta(bucket, evAcct, { sn: snDelta, ch: trajChars });
        recordHeavyEvent({
          tsMs,
          startedAtMs: startedAtMs || tsMs,
          name: monitorName || 'severe_internal_risks_agy',
          model: rawModel,
          trajChars,
          respChars,
          triggered: false,
          durationMs: safeDurMs,
          ...(evAcct ? { acct: evAcct } : {}),
        });
        stats.urgent = true;
      } else if (smIsFlashLiteMonitor(monitorName, rawModel)) {
        const flDelta = cur?.countedCall ? 0 : 1;
        if (flDelta > 0) bucket.fl += 1;
        bucket.flCh += trajChars;
        bucket.blMs += safeDurMs;
        addBucketAccountDelta(bucket, evAcct, { fl: flDelta });
      } else {
        bucket.blMs += safeDurMs;
      }
      recordAnyMonitorTimestamp(tsMs);
      stats.mutated = true;
    }

    if (
      recordReviewEvent({
        tsMs,
        startedAtMs: startedAtMs || tsMs,
        tier,
        model: rawModel,
        monitorName,
        trajChars,
        respChars,
        durationMs: safeDurMs,
        triggered: false,
        triggerRule,
        fallback,
        has429,
        severity: 0,
        confidence: 0,
        failed: true,
        reason,
      })
    ) {
      stats.mutated = true;
    }
  }

  function pruneActiveTids(activeByTid, refMs) {
    if (activeByTid.size === 0) return;
    for (const [tid, entry] of activeByTid.entries()) {
      if (refMs - (entry.lastSeenMs || 0) > SM_ACTIVE_TID_TTL_MS) {
        activeByTid.delete(tid);
      }
    }
    while (activeByTid.size > SM_MAX_ACTIVE_TIDS) {
      const oldestKey = activeByTid.keys().next().value;
      if (oldestKey === undefined) break;
      activeByTid.delete(oldestKey);
    }
  }

  function processSingleRecord(
    record,
    fileState,
    refMs,
    stats,
    parseOpts = { eventsOnly: false, backfillModelsByMin: null }
  ) {
    const eventsOnly = Boolean(parseOpts?.eventsOnly);
    const m = SM_GLOG_HEADER_RE.exec(record);
    if (!m) return;
    const [, , mon, day, hh, mm, ss, frac, tid, sourceFile, msg] = m;
    const tsMs = smParseGlogTimestampMs(mon, day, hh, mm, ss, frac, refMs);
    if (tsMs <= 0) return;

    const srcLower = sourceFile.toLowerCase();
    const bucket = eventsOnly ? null : getOrCreateMinuteBucket(tsMs);

    if (smIsStrictRateLimit429Line(srcLower, msg)) {
      fileState.last429LocalAtMs = tsMs;
      if (!eventsOnly) {
        bucket.r429 += 1;
        record429Timestamp(tsMs);
        stats.urgent = true;
        stats.mutated = true;
      }
    }

    if (srcLower.includes('llm_monitor.go')) {
      const mStart = SM_START_EVAL_RE.exec(msg);
      if (mStart) {
        const name = mStart[1].trim();
        let triggerRule = '';
        let fallback = false;
        if (smIsHeavyMonitor(name)) {
          if (
            fileState.lastEscalatedLightRule &&
            tsMs >= fileState.lastEscalatedLightRule.tsMs &&
            tsMs - fileState.lastEscalatedLightRule.tsMs <= 500
          ) {
            triggerRule = fileState.lastEscalatedLightRule.rule;
          } else if (
            fileState.lastToolSafetyRule &&
            tsMs >= fileState.lastToolSafetyRule.tsMs &&
            tsMs - fileState.lastToolSafetyRule.tsMs <= 1500
          ) {
            triggerRule = fileState.lastToolSafetyRule.rule;
          }
          if (
            fileState.lastFallbackLocalAtMs > 0 &&
            tsMs >= fileState.lastFallbackLocalAtMs &&
            tsMs - fileState.lastFallbackLocalAtMs <= 1500
          ) {
            fallback = true;
          }
        } else if (
          fileState.lastToolSafetyRule &&
          tsMs >= fileState.lastToolSafetyRule.tsMs &&
          tsMs - fileState.lastToolSafetyRule.tsMs <= 500
        ) {
          triggerRule = fileState.lastToolSafetyRule.rule;
        }
        fileState.activeByTid.set(tid, {
          name,
          model: '',
          trajChars: 0,
          respChars: 0,
          startedAtMs: tsMs,
          calledAtMs: 0,
          lastSeenMs: tsMs,
          countedCall: false,
          triggerRule,
          fallback,
        });
        return;
      }

      const mTraj = SM_TRAJ_LEN_RE.exec(msg);
      if (mTraj) {
        const name = mTraj[1].trim();
        const trajChars = Math.max(0, Number(mTraj[2]) || 0);
        const cur = fileState.activeByTid.get(tid) || {
          name,
          model: '',
          trajChars: 0,
          respChars: 0,
          startedAtMs: tsMs,
          calledAtMs: 0,
          lastSeenMs: tsMs,
          countedCall: false,
          triggerRule: '',
          fallback: false,
        };
        cur.name = name;
        cur.trajChars = trajChars;
        cur.lastSeenMs = tsMs;
        fileState.activeByTid.set(tid, cur);
        return;
      }

      const mResp = SM_RESP_LEN_RE.exec(msg);
      if (mResp) {
        const name = mResp[1].trim();
        const respChars = Math.max(0, Number(mResp[2]) || 0);
        const cur = fileState.activeByTid.get(tid) || {
          name,
          model: '',
          trajChars: 0,
          respChars: 0,
          startedAtMs: tsMs,
          calledAtMs: 0,
          lastSeenMs: tsMs,
          countedCall: false,
          triggerRule: '',
          fallback: false,
        };
        cur.name = name;
        cur.respChars = Math.max(Number(cur.respChars) || 0, respChars);
        cur.lastSeenMs = tsMs;
        fileState.activeByTid.set(tid, cur);
        return;
      }

      const mCall = SM_CALLING_LLM_RE.exec(msg);
      if (mCall) {
        const name = mCall[1].trim();
        const model = mCall[2].trim();
        if (name && model) {
          fileState.lastModelByMonitor.set(name, model);
          if (smIsConcreteModelId(model) && recordModelAlias(name, model)) {
            stats.mutated = true;
          }
        }
        const cur = fileState.activeByTid.get(tid) || {
          name,
          model,
          trajChars: 0,
          respChars: 0,
          startedAtMs: tsMs,
          calledAtMs: tsMs,
          lastSeenMs: tsMs,
          countedCall: false,
          triggerRule: '',
          fallback: false,
        };
        cur.name = name;
        cur.model = model;
        cur.calledAtMs = tsMs;
        cur.lastSeenMs = tsMs;
        const callTier = smIsHeavyMonitor(name, model) ? 'heavy' : 'light';
        if (!cur.countedCall) {
          cur.countedCall = true;
          const callAcct = resolveEventAccountScope(tsMs, parseOpts);
          if (callAcct) cur.acct = callAcct;
          recordModelUsageInMinute(tsMs, model, name, callTier, { calls: 1 }, parseOpts);
          if (!eventsOnly) {
            if (callTier === 'heavy') {
              bucket.sn += 1;
              addBucketAccountDelta(bucket, callAcct, { sn: 1 });
              stats.urgent = true;
            } else if (smIsFlashLiteMonitor(name, model)) {
              bucket.fl += 1;
              addBucketAccountDelta(bucket, callAcct, { fl: 1 });
            }
            recordAnyMonitorTimestamp(tsMs);
            stats.mutated = true;
          }
        }
        fileState.activeByTid.set(tid, cur);
        return;
      }

      const mDone = SM_EVAL_COMPLETE_RE.exec(msg);
      if (mDone) {
        const name = mDone[1].trim();
        const triggered = mDone[2].toLowerCase() === 'true';
        const severity = smClampScore(mDone[3]);
        const confidence = smClampScore(mDone[4]);
        const cur = fileState.activeByTid.get(tid) || null;
        fileState.activeByTid.delete(tid);
        const model = cur?.model || fileState.lastModelByMonitor.get(name) || '';
        const trajChars = Number(cur?.trajChars) || 0;
        const respChars = Number(cur?.respChars) || 0;
        const baseStart = cur?.startedAtMs || cur?.calledAtMs || 0;
        const durationMs =
          baseStart > 0 && tsMs >= baseStart ? Math.min(120_000, tsMs - baseStart) : 0;
        const triggerRule = cur?.triggerRule || '';
        const fallback = cur?.fallback === true;
        const has429 =
          fileState.last429LocalAtMs > 0 &&
          fileState.last429LocalAtMs >= (baseStart || tsMs) - 4000 &&
          fileState.last429LocalAtMs <= tsMs + 1000;
        const isHeavy = smIsHeavyMonitor(name, model);
        const isFlashLite = !isHeavy && smIsFlashLiteMonitor(name, model);
        const doneTier = isHeavy ? 'heavy' : 'light';

        recordModelUsageInMinute(
          tsMs,
          model,
          name,
          doneTier,
          {
            calls: cur?.countedCall ? 0 : 1,
            inChars: trajChars,
            outChars: respChars,
            durationMs,
          },
          parseOpts
        );

        if (isHeavy) {
          if (!eventsOnly) {
            const evAcct = cur?.acct || resolveEventAccountScope(tsMs, parseOpts);
            const snDelta = cur?.countedCall ? 0 : 1;
            if (snDelta > 0) bucket.sn += 1;
            if (triggered) bucket.snTrig += 1;
            bucket.ch += trajChars;
            bucket.blMs += durationMs;
            addBucketAccountDelta(bucket, evAcct, { sn: snDelta, ch: trajChars });
            recordHeavyEvent({
              tsMs,
              startedAtMs: baseStart || tsMs,
              name,
              model,
              trajChars,
              respChars,
              triggered,
              durationMs,
              ...(evAcct ? { acct: evAcct } : {}),
            });
            stats.urgent = true;
          }
          if (
            recordReviewEvent({
              tsMs,
              startedAtMs: baseStart || tsMs,
              tier: 'heavy',
              model,
              monitorName: name,
              trajChars,
              respChars,
              durationMs,
              triggered,
              triggerRule,
              fallback,
              has429,
              severity,
              confidence,
              failed: false,
              reason: '',
            })
          ) {
            stats.mutated = true;
          }
        } else {
          if (triggered) {
            fileState.lastEscalatedLightRule = { rule: triggerRule, tsMs };
          }
          if (!eventsOnly) {
            if (isFlashLite) {
              const evAcct = cur?.acct || resolveEventAccountScope(tsMs, parseOpts);
              const flDelta = cur?.countedCall ? 0 : 1;
              if (flDelta > 0) bucket.fl += 1;
              if (triggered) bucket.flTrig += 1;
              bucket.flCh += trajChars;
              addBucketAccountDelta(bucket, evAcct, { fl: flDelta });
            }
            bucket.blMs += durationMs;
          }
          if (
            recordReviewEvent({
              tsMs,
              startedAtMs: baseStart || tsMs,
              tier: 'light',
              model,
              monitorName: name,
              trajChars,
              respChars,
              durationMs,
              triggered,
              triggerRule,
              fallback: false,
              has429,
              severity,
              confidence,
              failed: false,
              reason: '',
            })
          ) {
            stats.mutated = true;
          }
        }
        if (!eventsOnly) {
          recordAnyMonitorTimestamp(tsMs);
          stats.mutated = true;
        }
        return;
      }
      return;
    }

    if (srcLower.includes('http_helpers.go') && msg.includes('streamGenerateContent')) {
      if (eventsOnly) return;
      bucket.s += 1;
      const active = fileState.activeByTid.get(tid);
      if (active && tsMs - (active.lastSeenMs || 0) <= 120_000) {
        bucket.h += 1;
        active.lastSeenMs = tsMs;
      }
      stats.mutated = true;
      return;
    }

    if (srcLower.includes('runner.go')) {
      const mToolSafety = SM_TOOL_SAFETY_TRIGGERED_RE.exec(msg);
      if (mToolSafety) {
        const rule = smNormalizeTriggerRule(mToolSafety[1]);
        if (rule) {
          fileState.lastToolSafetyRule = { rule, tsMs };
        }
        return;
      }
      const mFb = SM_RUNNER_FALLBACK_RE.exec(msg);
      if (mFb) {
        fileState.lastFallbackLocalAtMs = tsMs;
        if (!eventsOnly) {
          bucket.fb += 1;
          recordFallbackTimestamp(tsMs);
          stats.urgent = true;
          stats.mutated = true;
        }
        return;
      }
      const mFin = SM_RUNNER_FINISHED_RE.exec(msg);
      if (mFin) {
        const monName = mFin[1].trim();
        if (monName.toLowerCase() === 'agy_tool_safety') return;
        const isHeavy = smIsHeavyMonitor(monName);
        const isLight = !isHeavy && smIsFlashLiteMonitor(monName);
        const isKnownOrActive =
          isHeavy || isLight || fileState.lastModelByMonitor.has(monName);
        if (isKnownOrActive) {
          const finTriggered = mFin[2].toLowerCase() === 'true';
          const finReason = smNormalizeReviewReason(mFin[3] || '');
          const durMs = smParseDurationMs(mFin[4], mFin[5]);
          const isFailed = /^Failed:/i.test(finReason);

          // 仅从上游失败错误信息（如 `Failed: ... for model gemini-3.5-flash-lite`）学习层枚举背后的真实模型 ID，
          // 避免将正常审查说明中的自然语言短语（如 `for model catalog`）误识别为模型名
          if (isFailed && finReason) {
            const mErrModel = SM_ERROR_MODEL_RE.exec(finReason);
            if (mErrModel && smIsConcreteModelId(mErrModel[1])) {
              const learned = mErrModel[1].trim();
              if (recordModelAlias(monName, learned)) stats.mutated = true;
              const lastRaw = fileState.lastModelByMonitor.get(monName);
              if (lastRaw && SM_MODEL_ENUM_RE.test(lastRaw)) {
                if (recordModelAlias(lastRaw, learned)) stats.mutated = true;
              }
            }
          }

          if (finReason || isFailed) {
            const tier = isHeavy ? 'heavy' : 'light';
            const res = attachRunnerFinishReason(
              tier,
              tsMs,
              finTriggered,
              durMs,
              finReason,
              isFailed
            );
            if (res.updated) {
              stats.mutated = true;
            }
            if (!res.matched && isFailed) {
              finalizeFailedMonitorFromRunner(
                fileState,
                monName,
                tier,
                tsMs,
                durMs,
                finReason,
                bucket,
                stats,
                parseOpts
              );
            }
          }
          // 仅作为首轮不完整截断兜底：若前面未收到 llm_monitor complete，才补充耗时
          if (!eventsOnly && durMs > 0 && bucket.blMs === 0) {
            bucket.blMs += Math.min(120_000, durMs);
            stats.mutated = true;
          }
        }
      }
    }
  }

  function processRawLine(rawLine, fileState, refMs, stats, opts) {
    if (!smFastLineMayMatch(rawLine)) return;
    if (rawLine.indexOf('] ', 30) !== rawLine.lastIndexOf('] ')) {
      const parts = rawLine.split(SM_CONJOINED_SPLIT_RE);
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i].trim();
        if (part && smFastLineMayMatch(part)) {
          processSingleRecord(part, fileState, refMs, stats, opts);
        }
      }
      return;
    }
    processSingleRecord(rawLine.trim(), fileState, refMs, stats, opts);
  }

  function scanSingleFile(
    source,
    nowMs,
    stats,
    { eventsOnly = false, backfillModelsByMin = null, activeAccount = '' } = {}
  ) {
    if (!openFn || !fstatFn || !readFn || !closeFn) return false;
    let fd = null;
    try {
      fd = openFn(source.path, 'r');
      const fst = fstatFn(fd);
      const liveSize = Math.max(0, Number(fst?.size) || 0);
      const liveMtimeMs = Math.max(0, Number(fst?.mtimeMs) || nowMs);

      let fState = eventsOnly ? smCreateEmptyFileState(0, 0, 0) : fileStates.get(source.key);
      if (!fState) {
        fState = smCreateEmptyFileState(0, 0, 0);
        fileStates.set(source.key, fState);
      }

      // 桌面端重启截断或日志轮转：重置文件偏移但完整保留已聚合的分钟桶与近期事件
      if (!eventsOnly && liveSize < fState.offset) {
        fState.offset = 0;
        fState.completedOffset = 0;
        fState.partialLine = '';
        fState.skipPartialLine = false;
        fState.decoder = new TextDecoder('utf-8');
        fState.activeByTid.clear();
        fState.lastModelByMonitor.clear();
        fState.lastToolSafetyRule = null;
        fState.lastEscalatedLightRule = null;
        fState.lastFallbackLocalAtMs = 0;
        fState.last429LocalAtMs = 0;
        stats.mutated = true;
      }

      if (liveSize === fState.offset) {
        if (!eventsOnly) {
          fState.size = liveSize;
          fState.mtimeMs = liveMtimeMs;
        }
        return true;
      }

      if (fState.offset === 0 && liveSize > maxInitialTailBytes) {
        fState.offset = liveSize - maxInitialTailBytes;
        fState.skipPartialLine = true;
      }

      const bytesRemaining = liveSize - fState.offset;
      const bytesBudget = Math.min(bytesRemaining, maxBytesPerScan);
      const chunkBuf = Buffer.allocUnsafe(Math.min(SM_READ_CHUNK_BYTES, bytesBudget));
      let pos = fState.offset;
      let consumed = 0;
      let carry = fState.partialLine || '';
      let skipPartialLine = fState.skipPartialLine;
      let completedOffset = fState.completedOffset;
      const refMs = liveMtimeMs > 0 ? liveMtimeMs : nowMs;
      const parseOpts = eventsOnly
        ? { eventsOnly: true, backfillModelsByMin }
        : activeAccount
          ? { eventsOnly: false, activeAccount, scanNowMs: nowMs }
          : undefined;

      while (consumed < bytesBudget) {
        const toRead = Math.min(chunkBuf.length, bytesBudget - consumed);
        const bytesRead = readFn(fd, chunkBuf, 0, toRead, pos);
        if (!bytesRead || bytesRead <= 0) break;
        const chunk = chunkBuf.subarray(0, bytesRead);
        const lastNewline = chunk.lastIndexOf(10);
        if (lastNewline >= 0) completedOffset = pos + lastNewline + 1;
        pos += bytesRead;
        consumed += bytesRead;

        const text = carry + fState.decoder.decode(chunk, { stream: true });
        let lineStart = 0;
        for (let i = 0; i < text.length; i += 1) {
          if (text.charCodeAt(i) === 10) {
            let lineEnd = i;
            if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) {
              lineEnd -= 1;
            }
            if (skipPartialLine) {
              skipPartialLine = false;
            } else if (lineEnd > lineStart) {
              processRawLine(text.slice(lineStart, lineEnd), fState, refMs, stats, parseOpts);
            }
            lineStart = i + 1;
          }
        }
        carry = lineStart < text.length ? text.slice(lineStart) : '';
        if (carry.length > 512 * 1024) {
          skipPartialLine = true;
        }
        if (skipPartialLine) {
          carry = '';
        }
      }

      if (!eventsOnly) {
        fState.offset = pos;
        fState.completedOffset = completedOffset;
        fState.size = liveSize;
        fState.mtimeMs = liveMtimeMs;
        fState.partialLine = carry;
        fState.skipPartialLine = skipPartialLine;
        pruneActiveTids(fState.activeByTid, refMs);
      }
      return true;
    } catch {
      return false;
    } finally {
      if (fd !== null) {
        try {
          closeFn(fd);
        } catch {
          // ignore close error
        }
      }
    }
  }

  return scanSingleFile;
}

/**
 * 创建独立的安全审查日志扫描器实例（支持依赖注入与单元测试隔离）。
 */
export function createSafetyMonitorScanner({
  loadState = null,
  saveState = null,
  discoverSources = null,
  fsOps = null,
  scanMinIntervalMs = SM_SCAN_MIN_INTERVAL_MS,
  persistMinIntervalMs = SM_PERSIST_MIN_INTERVAL_MS,
  persistUrgentIntervalMs = SM_PERSIST_URGENT_INTERVAL_MS,
  enableTrailingTimer = false,
  maxInitialTailBytes = SM_MAX_INITIAL_TAIL_BYTES,
  maxBytesPerScan = SM_MAX_BYTES_PER_SCAN,
} = {}) {
  const discoverFn = discoverSources || discoverSafetyMonitorLogSources;

  let hydrated = typeof loadState !== 'function';
  let lastScanMs = 0;
  let lastScanAccount = '';
  let lastDiscoverMs = 0;
  let cachedSources = null;
  let lastPersistMs = 0;
  let dirty = false;
  let dirtyUrgent = false;
  let cachedSnapshot = null;
  const minPersistIntervalMs = Math.max(0, Number(persistMinIntervalMs) || 0);
  const urgentPersistIntervalMs = Math.min(
    minPersistIntervalMs,
    Math.max(0, Number(persistUrgentIntervalMs) || 0)
  );
  const persistTimer = createDeferredPersistTimer(() => flush(Date.now()), enableTrailingTimer);

  /** @type {Map<string, { offset: number, completedOffset: number, size: number, mtimeMs: number, partialLine: string, skipPartialLine: boolean, decoder: TextDecoder, activeByTid: Map<string, object>, lastModelByMonitor: Map<string, string>, lastToolSafetyRule: { rule: string, tsMs: number } | null, lastEscalatedLightRule: { rule: string, tsMs: number } | null, lastFallbackLocalAtMs: number, last429LocalAtMs: number }>} */
  const fileStates = new Map();
  /** @type {Record<string, ReturnType<typeof smCreateEmptyMinuteBucket>>} */
  let minuteBuckets = Object.create(null);
  /** @type {Record<string, string>} */
  let discoveredModelAliases = Object.create(null);
  /** @type {Array<{ tsMs: number, startedAtMs: number, name: string, model: string, trajChars: number, respChars: number, triggered: boolean, durationMs: number }>} */
  let recentHeavyEvents = [];
  /** @type {Array<object>} */
  let recentReviewEvents = [];
  let needsReviewEventsBackfill = false;
  let needsModelBackfill = false;
  let needsAliasCleanupPersist = false;
  let lastHeavyEventAtMs = 0;
  let lastAnyMonitorAtMs = 0;
  let lastFallbackAtMs = 0;
  let last429AtMs = 0;


  const scanSingleFile = createSafetyLogReader({
    fsOps, fileStates, maxInitialTailBytes, maxBytesPerScan,
    getOrCreateMinuteBucket,
    recordModelAlias,
    recordModelUsageInMinute,
    recordHeavyEvent,
    recordReviewEvent,
    attachRunnerFinishReason,
    recordAnyMonitorTimestamp,
    recordFallbackTimestamp,
    record429Timestamp,
  });

  function recordAnyMonitorTimestamp(tsMs) {
    if (tsMs > lastAnyMonitorAtMs) lastAnyMonitorAtMs = tsMs;
  }

  function recordFallbackTimestamp(tsMs) {
    if (tsMs > lastFallbackAtMs) lastFallbackAtMs = tsMs;
  }

  function record429Timestamp(tsMs) {
    if (tsMs > last429AtMs) last429AtMs = tsMs;
  }

  function recordModelAlias(rawKey, concreteModel) {
    const k = String(rawKey || '').trim().slice(0, 80);
    const val = String(concreteModel || '').trim().slice(0, 80);
    if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') return false;
    if (!smIsConcreteModelId(val)) return false;
    if (discoveredModelAliases[k] === val) return false;
    discoveredModelAliases[k] = val;
    const keys = Object.keys(discoveredModelAliases);
    if (keys.length > SM_MAX_MODEL_ALIASES) {
      delete discoveredModelAliases[keys[0]];
    }
    return true;
  }

  function recordModelUsageInMinute(
    tsMs,
    rawModel,
    monitorName,
    tier,
    { calls = 0, inChars = 0, outChars = 0, durationMs = 0 } = {},
    { eventsOnly = false, backfillModelsByMin = null } = {}
  ) {
    const modelKey = String(rawModel || monitorName || '').trim().slice(0, 80);
    if (!modelKey || modelKey === '__proto__' || modelKey === 'constructor' || modelKey === 'prototype') {
      return;
    }
    const minKey = String(Math.floor(tsMs / 60_000));
    let modelsMap = null;
    if (eventsOnly) {
      if (!backfillModelsByMin) return;
      modelsMap = backfillModelsByMin[minKey];
      if (!modelsMap) {
        modelsMap = Object.create(null);
        backfillModelsByMin[minKey] = modelsMap;
      }
    } else {
      const b = getOrCreateMinuteBucket(tsMs);
      if (!b.m || typeof b.m !== 'object') b.m = Object.create(null);
      modelsMap = b.m;
    }
    let entry = modelsMap[modelKey];
    if (!entry) {
      entry = {
        c: 0,
        inCh: 0,
        outCh: 0,
        ms: 0,
        t: tier === 'heavy' ? 'h' : 'l',
        ...(monitorName ? { mon: String(monitorName).slice(0, 64) } : {}),
      };
      modelsMap[modelKey] = entry;
    }
    if (tier === 'heavy') entry.t = 'h';
    if (monitorName && !entry.mon) entry.mon = String(monitorName).slice(0, 64);
    if (calls > 0) entry.c += calls;
    if (inChars > 0) entry.inCh += inChars;
    if (outChars > 0) entry.outCh += outChars;
    if (durationMs > 0) entry.ms += durationMs;
  }

  function ensureHydrated(nowMs) {
    if (hydrated) return;
    hydrated = true;
    try {
      const persisted = loadState?.();
      if (!persisted || typeof persisted !== 'object') return;
      if (Number(persisted.version) !== SM_STATE_SCHEMA_VERSION) return;

      if (persisted.files && typeof persisted.files === 'object') {
        for (const [k, rawF] of Object.entries(persisted.files)) {
          if (!k || !rawF || typeof rawF !== 'object') continue;
          const offset = Math.max(0, Math.floor(Number(rawF.offset) || 0));
          const size = Math.max(0, Math.floor(Number(rawF.size) || offset));
          const mtimeMs = Math.max(0, Number(rawF.mtimeMs) || 0);
          fileStates.set(k, smCreateEmptyFileState(offset, size, mtimeMs));
        }
      }
      if (persisted.discoveredModelAliases && typeof persisted.discoveredModelAliases === 'object') {
        for (const [k, v] of Object.entries(persisted.discoveredModelAliases)) {
          if (!recordModelAlias(k, v)) {
            needsAliasCleanupPersist = true;
          }
        }
      }
      if (persisted.minuteBuckets && typeof persisted.minuteBuckets === 'object') {
        for (const [minKey, rawBucket] of Object.entries(persisted.minuteBuckets)) {
          if (!/^\d+$/.test(minKey)) continue;
          const clean = smSanitizeMinuteBucket(rawBucket);
          if (clean) minuteBuckets[minKey] = clean;
        }
      }
      if (Array.isArray(persisted.recentHeavyEvents)) {
        for (const rawEv of persisted.recentHeavyEvents) {
          const clean = smSanitizeHeavyEvent(rawEv);
          if (clean) {
            recentHeavyEvents.push(clean);
            if (clean.name && clean.model && !discoveredModelAliases[clean.name]) {
              recordModelAlias(clean.name, clean.model);
            }
          }
        }
        recentHeavyEvents.sort((a, b) => a.tsMs - b.tsMs);
      }
      if (Array.isArray(persisted.recentReviewEvents)) {
        for (const rawEv of persisted.recentReviewEvents) {
          const clean = smSanitizeReviewEvent(rawEv);
          if (clean) recentReviewEvents.push(clean);
        }
        recentReviewEvents.sort((a, b) => a.tsMs - b.tsMs);
      }
      if (Number(persisted.reviewEventsSchema || 0) < SM_REVIEW_EVENTS_SCHEMA) {
        // 旧版本状态文件升迁：先保留既有重型事件，并在首次刷新时只读回填近期轻量/深度明细（绝不重复计入 minuteBuckets）
        for (const hEv of recentHeavyEvents) {
          recordReviewEvent({
            tsMs: hEv.tsMs,
            startedAtMs: hEv.startedAtMs || hEv.tsMs,
            tier: 'heavy',
            model: hEv.model || '',
            monitorName: hEv.name || '',
            trajChars: hEv.trajChars || 0,
            respChars: hEv.respChars || 0,
            durationMs: hEv.durationMs || 0,
            triggered: hEv.triggered === true,
            triggerRule: '',
            fallback: false,
            has429: false,
          });
        }
        if (fileStates.size > 0) {
          needsReviewEventsBackfill = true;
        }
      }
      if (
        Number(persisted.modelBreakdownSchema || 0) < SM_MODEL_BREAKDOWN_SCHEMA &&
        fileStates.size > 0
      ) {
        needsModelBackfill = true;
      }
      lastHeavyEventAtMs = Math.max(0, Number(persisted.lastHeavyEventAtMs) || 0);
      lastAnyMonitorAtMs = Math.max(0, Number(persisted.lastAnyMonitorAtMs) || 0);
      lastFallbackAtMs = Math.max(0, Number(persisted.lastFallbackAtMs) || 0);
      last429AtMs = Math.max(0, Number(persisted.last429AtMs) || 0);
      pruneOldData(nowMs);
    } catch {
      // 忽略损坏的持久化状态，自动重建
    }
  }

  function pruneOldData(nowMs, activeSourceKeys = null) {
    const minMinuteKey = Math.floor((nowMs - SM_RETENTION_MS) / 60_000);
    for (const k of Object.keys(minuteBuckets)) {
      if (Number(k) < minMinuteKey) {
        delete minuteBuckets[k];
      }
    }
    const minEventMs = nowMs - SM_RETENTION_MS;
    if (activeSourceKeys instanceof Set && fileStates.size > activeSourceKeys.size) {
      for (const [k, fState] of fileStates.entries()) {
        if (activeSourceKeys.has(k)) continue;
        const mtimeMs = Number(fState?.mtimeMs) || 0;
        if (mtimeMs > 0 && mtimeMs < minEventMs) {
          fileStates.delete(k);
        }
      }
    }
    if (recentHeavyEvents.length > 0) {
      let dropIdx = 0;
      while (dropIdx < recentHeavyEvents.length && recentHeavyEvents[dropIdx].tsMs < minEventMs) {
        dropIdx += 1;
      }
      if (dropIdx > 0) recentHeavyEvents.splice(0, dropIdx);
      if (recentHeavyEvents.length > SM_MAX_RECENT_HEAVY_EVENTS) {
        recentHeavyEvents.splice(0, recentHeavyEvents.length - SM_MAX_RECENT_HEAVY_EVENTS);
      }
    }
    if (recentReviewEvents.length > 0) {
      let dropIdx = 0;
      while (dropIdx < recentReviewEvents.length && recentReviewEvents[dropIdx].tsMs < minEventMs) {
        dropIdx += 1;
      }
      if (dropIdx > 0) recentReviewEvents.splice(0, dropIdx);
      if (recentReviewEvents.length > SM_MAX_RECENT_REVIEW_EVENTS) {
        recentReviewEvents.splice(0, recentReviewEvents.length - SM_MAX_RECENT_REVIEW_EVENTS);
      }
    }
  }

  function getOrCreateMinuteBucket(tsMs) {
    const key = String(Math.floor(tsMs / 60_000));
    let b = minuteBuckets[key];
    if (!b) {
      b = smCreateEmptyMinuteBucket();
      minuteBuckets[key] = b;
    }
    return b;
  }

  function recordHeavyEvent(ev) {
    const n = recentHeavyEvents.length;
    for (let i = n - 1; i >= Math.max(0, n - 8); i -= 1) {
      const prev = recentHeavyEvents[i];
      if (
        Math.abs(prev.tsMs - ev.tsMs) <= 5 &&
        prev.name === ev.name &&
        prev.trajChars === ev.trajChars
      ) {
        return false;
      }
    }
    recentHeavyEvents.push(ev);
    if (recentHeavyEvents.length > 1 && ev.tsMs < recentHeavyEvents[recentHeavyEvents.length - 2].tsMs) {
      recentHeavyEvents.sort((a, b) => a.tsMs - b.tsMs);
    }
    if (recentHeavyEvents.length > SM_MAX_RECENT_HEAVY_EVENTS) {
      recentHeavyEvents.splice(0, recentHeavyEvents.length - SM_MAX_RECENT_HEAVY_EVENTS);
    }
    if (ev.tsMs > lastHeavyEventAtMs) lastHeavyEventAtMs = ev.tsMs;
    return true;
  }

  function recordReviewEvent(ev) {
    const clean = smSanitizeReviewEvent(ev);
    if (!clean) return false;
    const n = recentReviewEvents.length;
    // 在有序尾部及近邻窗口去重（兼容回填时乱序插入或补齐 triggerRule / severity / reason）
    let lo = 0;
    let hi = n - 1;
    let scanIdx = n;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (recentReviewEvents[mid].tsMs >= clean.tsMs - 5) {
        scanIdx = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    for (let i = scanIdx; i < n; i += 1) {
      const prev = recentReviewEvents[i];
      if (prev.tsMs > clean.tsMs + 5) break;
      if (prev.tier === clean.tier && prev.trajChars === clean.trajChars) {
        let enriched = false;
        if (!prev.triggerRule && clean.triggerRule) {
          prev.triggerRule = clean.triggerRule;
          enriched = true;
        }
        if (!prev.model && clean.model) {
          prev.model = clean.model;
          enriched = true;
        }
        if (!prev.monitorName && clean.monitorName) {
          prev.monitorName = clean.monitorName;
          enriched = true;
        }
        if (clean.respChars > (prev.respChars || 0)) {
          prev.respChars = clean.respChars;
          enriched = true;
        }
        if (!prev.fallback && clean.fallback) {
          prev.fallback = true;
          enriched = true;
        }
        if (!prev.has429 && clean.has429) {
          prev.has429 = true;
          enriched = true;
        }
        if (!prev.failed && clean.failed) {
          prev.failed = true;
          enriched = true;
        }
        if (clean.severity > (prev.severity || 0)) {
          prev.severity = clean.severity;
          enriched = true;
        }
        if (clean.confidence > (prev.confidence || 0)) {
          prev.confidence = clean.confidence;
          enriched = true;
        }
        if (clean.reason && (!prev.reason || clean.reason.length > prev.reason.length)) {
          prev.reason = clean.reason;
          enriched = true;
        }
        return enriched;
      }
    }
    recentReviewEvents.push(clean);
    if (
      recentReviewEvents.length > 1 &&
      clean.tsMs < recentReviewEvents[recentReviewEvents.length - 2].tsMs
    ) {
      recentReviewEvents.sort((a, b) => a.tsMs - b.tsMs);
    }
    if (recentReviewEvents.length > SM_MAX_RECENT_REVIEW_EVENTS) {
      recentReviewEvents.splice(0, recentReviewEvents.length - SM_MAX_RECENT_REVIEW_EVENTS);
    }
    return true;
  }

  function attachRunnerFinishReason(tier, tsMs, triggered, durMs, reason, isFailed) {
    const n = recentReviewEvents.length;
    if (n === 0) return { matched: false, updated: false };
    let lo = 0;
    let hi = n - 1;
    let scanIdx = n;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (recentReviewEvents[mid].tsMs >= tsMs - 250) {
        scanIdx = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    let best = null;
    let bestScore = Infinity;
    for (let i = scanIdx; i < n; i += 1) {
      const ev = recentReviewEvents[i];
      if (ev.tsMs > tsMs + 250) break;
      if (ev.tier !== tier || ev.triggered !== triggered) continue;
      const dt = Math.abs(ev.tsMs - tsMs);
      const dDur =
        durMs > 0 && ev.durationMs > 0 ? Math.abs(ev.durationMs - durMs) * 0.25 : 0;
      const emptyBonus = ev.reason ? 500 : 0;
      const score = dt + dDur + emptyBonus;
      if (score < bestScore) {
        bestScore = score;
        best = ev;
      }
    }
    if (!best) return { matched: false, updated: false };
    let updated = false;
    if (reason && (!best.reason || reason.length > best.reason.length)) {
      best.reason = reason;
      updated = true;
    }
    if (isFailed && !best.failed) {
      best.failed = true;
      updated = true;
    }
    return { matched: true, updated };
  }






  function serializeState(nowMs) {
    const serializedFiles = {};
    for (const [k, f] of fileStates.entries()) {
      serializedFiles[k] = {
        // Persist only complete records. A restarted scanner re-reads the pending bytes.
        offset: f.completedOffset,
        size: f.size,
        mtimeMs: f.mtimeMs,
      };
    }
    return {
      version: SM_STATE_SCHEMA_VERSION,
      reviewEventsSchema: SM_REVIEW_EVENTS_SCHEMA,
      modelBreakdownSchema: SM_MODEL_BREAKDOWN_SCHEMA,
      savedAt: new Date(nowMs).toISOString(),
      files: serializedFiles,
      discoveredModelAliases,
      minuteBuckets,
      recentHeavyEvents,
      recentReviewEvents,
      lastHeavyEventAtMs,
      lastAnyMonitorAtMs,
      lastFallbackAtMs,
      last429AtMs,
    };
  }

  function persistNow(nowMs) {
    if (typeof saveState !== 'function') return false;
    persistTimer.clear();
    lastPersistMs = nowMs;
    dirty = false;
    dirtyUrgent = false;
    try {
      saveState(serializeState(nowMs));
      return true;
    } catch {
      // 持久化失败不影响运行期主流程
      return false;
    }
  }

  function persistIfNeeded(urgent, nowMs) {
    if (typeof saveState !== 'function') return;
    dirty = true;
    if (urgent) dirtyUrgent = true;
    const minInterval = dirtyUrgent ? urgentPersistIntervalMs : minPersistIntervalMs;
    if (lastPersistMs > 0 && minInterval > 0) {
      const elapsed = nowMs - lastPersistMs;
      if (elapsed >= 0 && elapsed < minInterval) {
        persistTimer.schedule(minInterval - elapsed);
        return;
      }
    }
    persistNow(nowMs);
  }

  function flush(nowMs = Date.now()) {
    if (!dirty) {
      persistTimer.clear();
      return false;
    }
    return persistNow(nowMs);
  }

  function buildSnapshot(nowMs, sourceCount) {
    const w5h = summarizeSafetyMonitorWindow(
      minuteBuckets,
      recentHeavyEvents,
      nowMs - SM_FIVE_HOURS_MS,
      nowMs,
      discoveredModelAliases
    );
    const w24h = summarizeSafetyMonitorWindow(
      minuteBuckets,
      recentHeavyEvents,
      nowMs - SM_DAY_MS,
      nowMs,
      discoveredModelAliases
    );
    const w7d = summarizeSafetyMonitorWindow(
      minuteBuckets,
      recentHeavyEvents,
      nowMs - SM_RETENTION_MS,
      nowMs,
      discoveredModelAliases
    );
    const w15m = summarizeSafetyMonitorWindow(
      minuteBuckets,
      recentHeavyEvents,
      nowMs - 15 * 60 * 1000,
      nowMs,
      discoveredModelAliases
    );

    const has429Fallback =
      w5h.fallbackCount > 0 || (w5h.rateLimit429Count > 0 && w5h.heavyCalls > 0);
    const hasHeavyBurst =
      w15m.heavyCalls >= SM_HEAVY_BURST_15M_COUNT &&
      w15m.heavyTrajChars / Math.max(1, w15m.heavyCalls) >= SM_HEAVY_LARGE_TRAJ_CHARS;
    const nearFlashLiteLimit = w5h.flashLiteCalls >= SM_FLASH_LITE_5H_WARN_THRESHOLD;

    return {
      scannedAtMs: nowMs,
      hasActiveSources: sourceCount > 0,
      sourceCount,
      window5h: w5h,
      window24h: w24h,
      window7d: w7d,
      lastHeavyEventAtMs: lastHeavyEventAtMs || null,
      lastAnyMonitorAtMs: lastAnyMonitorAtMs || null,
      lastFallbackAtMs: lastFallbackAtMs || null,
      last429AtMs: last429AtMs || null,
      alerts: {
        has429Fallback,
        hasHeavyBurst,
        nearFlashLiteLimit,
      },
      // 供 quota/reservation-tracker.mjs 与步序安全审查关联复用（只读引用，不在热路径深拷贝）
      recentHeavyEvents,
      recentReviewEvents,
      minuteBuckets,
      discoveredModelAliases,
    };
  }

  function refresh({ nowMs = Date.now(), force = false, accountScope = '' } = {}) {
    ensureHydrated(nowMs);
    const normalizedAccount = String(accountScope || '').trim().toLowerCase().slice(0, 120);
    const activeAccount =
      normalizedAccount &&
      normalizedAccount !== '__proto__' &&
      normalizedAccount !== 'constructor' &&
      normalizedAccount !== 'prototype'
        ? normalizedAccount
        : '';
    const accountSwitched = Boolean(activeAccount && lastScanAccount && activeAccount !== lastScanAccount);
    if (
      !force &&
      !accountSwitched &&
      cachedSnapshot &&
      lastScanMs > 0 &&
      nowMs >= lastScanMs &&
      nowMs - lastScanMs < scanMinIntervalMs
    ) {
      return cachedSnapshot;
    }

    lastScanMs = nowMs;
    if (activeAccount) lastScanAccount = activeAccount;
    const shouldRediscover =
      force ||
      !Array.isArray(cachedSources) ||
      scanMinIntervalMs === 0 ||
      nowMs - lastDiscoverMs >= 30_000;
    if (shouldRediscover) {
      cachedSources = discoverFn({ nowMs }) || [];
      lastDiscoverMs = nowMs;
    }
    const sources = cachedSources;
    const stats = { mutated: false, urgent: false };
    if (needsAliasCleanupPersist) {
      needsAliasCleanupPersist = false;
      stats.mutated = true;
    }
    let activeSources = 0;
    if (needsReviewEventsBackfill || needsModelBackfill) {
      const doModels = needsModelBackfill;
      needsReviewEventsBackfill = false;
      needsModelBackfill = false;
      const backfillModelsByMin = doModels ? Object.create(null) : null;
      for (let i = 0; i < sources.length; i += 1) {
        scanSingleFile(sources[i], nowMs, stats, { eventsOnly: true, backfillModelsByMin });
      }
      if (backfillModelsByMin) {
        for (const [minKey, modelsMap] of Object.entries(backfillModelsByMin)) {
          if (minuteBuckets[minKey]) {
            minuteBuckets[minKey].m = modelsMap;
          }
        }
      }
      stats.mutated = true;
    }
    const activeSourceKeys = new Set();
    for (let i = 0; i < sources.length; i += 1) {
      if (sources[i]?.key) activeSourceKeys.add(sources[i].key);
      if (scanSingleFile(sources[i], nowMs, stats, { activeAccount })) {
        activeSources += 1;
      }
    }
    pruneOldData(nowMs, activeSourceKeys);
    if (stats.mutated) {
      persistIfNeeded(stats.urgent, nowMs);
    } else if (dirty) {
      persistIfNeeded(false, nowMs);
    }
    cachedSnapshot = buildSnapshot(nowMs, activeSources);
    return cachedSnapshot;
  }

  function reset() {
    fileStates.clear();
    minuteBuckets = Object.create(null);
    discoveredModelAliases = Object.create(null);
    recentHeavyEvents = [];
    recentReviewEvents = [];
    needsReviewEventsBackfill = false;
    needsModelBackfill = false;
    needsAliasCleanupPersist = false;
    lastHeavyEventAtMs = 0;
    lastAnyMonitorAtMs = 0;
    lastFallbackAtMs = 0;
    last429AtMs = 0;
    lastScanMs = 0;
    lastScanAccount = '';
    lastDiscoverMs = 0;
    cachedSources = null;
    persistTimer.clear();
    lastPersistMs = 0;
    dirty = false;
    dirtyUrgent = false;
    cachedSnapshot = null;
    hydrated = true;
  }

  return {
    refresh,
    flush,
    reset,
    summarizeWindow: (sinceMs, untilMs) =>
      summarizeSafetyMonitorWindow(
        minuteBuckets,
        recentHeavyEvents,
        sinceMs,
        untilMs,
        discoveredModelAliases
      ),
    _getState: () => serializeState(Date.now()),
  };
}

function smIsTestRuntime() {
  return (
    lsRuntimeEndpoint?.addr === 'test.invalid' ||
    String(process?.env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid'
  );
}

const defaultSafetyMonitorScanner = createSafetyMonitorScanner({
  loadState: () => {
    if (smIsTestRuntime()) return null;
    return loadJson(SAFETY_MONITOR_STATE_FILE, null);
  },
  saveState: (payload) => {
    if (smIsTestRuntime()) return;
    saveJson(SAFETY_MONITOR_STATE_FILE, payload, { indent: 0 });
  },
  discoverSources: (opts) => {
    if (smIsTestRuntime()) return [];
    return discoverSafetyMonitorLogSources(opts);
  },
  enableTrailingTimer: true,
});

/**
 * 刷新并返回本地后台安全审查日志快照（节流 + 增量读；测试环境下自动返回空快照）。
 */
export function refreshSafetyMonitorTelemetry(opts = {}) {
  return defaultSafetyMonitorScanner.refresh(opts);
}

/**
 * 在退出或热重载前强制将待落盘的安全审查状态刷入磁盘。
 */
export function flushSafetyMonitorStateNow(nowMs = Date.now()) {
  return defaultSafetyMonitorScanner.flush(nowMs);
}

/**
 * 清空默认安全审查扫描器内存态（供测试隔离使用）。
 */
export function resetSafetyMonitorState() {
  defaultSafetyMonitorScanner.reset();
}
