/**
 * 客户端观测请求级吞吐率（TPS）、首字延迟（TTFT）、上下文构成拆解与模型身份归因计算模块。
 *
 * 核心设计原则：
 * 1. 采用客户端观测到的端到端请求耗时（包含排队等待、思考与工具调用生成），对纯文本生成与工具调用采用统一公式计算。
 * 2. 严禁基于速率上限裁剪异常值或动态篡改分母（如扣除思考时间或仅取流式片段耗时），保证统计口径客观一致。
 */

import { extractCleanUserRequestBody } from './shared/prompt-clean.mjs';

/** 速度测量口径版本号；当耗时或样本过滤算法变更时递增，用于触发旧版缓存测量字段失效重算 */
export const MEASUREMENT_VERSION = 4;

/** 模型身份归因版本号；当模型识别优先级或占位符清洗策略变更时递增 */
export const MODEL_IDENTITY_VERSION = 1;

/** 配额效率遥测字段版本号（stepStatus / toolProfile / thinkingLevel / orchestratorMeta / cacheBreak） */
export const EFFICIENCY_TELEMETRY_VERSION = 1;

export const GRAY_ROUTE_SUFFIX_RE =
  /(?:^|[-_.])(?:tiered|canary|exp|preview|ab)(?:[-_.\d]|$)/i;

const ROUTE_MODEL_ALIASES = new Map([
  ['model_placeholder_m667', 'Orchestrator (Carbon)'],
  ['model_placeholder_m681', 'Orchestrator (Argon)'],
  ['model_placeholder_m537', 'Orchestrator (Neon)'],
  ['model_placeholder_m669', 'Orchestrator Worker (Hydrogen)'],
  ['model_placeholder_m535', 'Gemini 4 Neon (XHigh)'],
  ['model_placeholder_m429', 'Gemini 4 Carbon (High)'],
  ['model_placeholder_m427', 'Gemini 4 Carbon (High)'],
  ['model_placeholder_m437', 'Gemini 4 Carbon (Medium)'],
  ['model_placeholder_m438', 'Gemini 4 Carbon (Low)'],
  ['model_placeholder_m528', 'Gemini 4 Hydrogen (XHigh)'],
  ['model_placeholder_m525', 'Gemini 4 Hydrogen (High)'],
  ['model_placeholder_m526', 'Gemini 4 Hydrogen (Medium)'],
  ['model_placeholder_m527', 'Gemini 4 Hydrogen (Low)'],
  ['model_placeholder_m559', 'Gemini 4 Helium (XHigh)'],
  ['model_placeholder_m556', 'Gemini 4 Helium (High)'],
  ['model_placeholder_m557', 'Gemini 4 Helium (Medium)'],
  ['model_placeholder_m558', 'Gemini 4 Helium (Low)'],
  ['model_placeholder_m417', 'Gemini 4 Argon (High)'],
  ['model_placeholder_m418', 'Gemini 4 Argon (Medium)'],
  ['model_placeholder_m419', 'Gemini 4 Argon (Low)'],
  ['model_placeholder_m318', 'Gemini 3.8 Flash (High)'],
  ['model_placeholder_m319', 'Gemini 3.8 Flash (Medium)'],
  ['model_placeholder_m320', 'Gemini 3.8 Flash (Low)'],
  ['model_placeholder_m322', 'Gemini 3.8 Flash (Tiered)'],
  ['model_placeholder_m406', 'Claude Opus 5.5 (Max)'],
  ['model_placeholder_m402', 'Claude Opus 5.5 (High)'],
  ['model_placeholder_m401', 'Claude Opus 5.5 (Medium)'],
  ['model_placeholder_m400', 'Claude Opus 5.5 (Low)'],
  ['model_placeholder_m368', 'Claude Opus 5.5'],
  ['model_placeholder_m407', 'Claude Sonnet 5.5 (Max)'],
  ['model_placeholder_m405', 'Claude Sonnet 5.5 (High)'],
  ['model_placeholder_m404', 'Claude Sonnet 5.5 (Medium)'],
  ['model_placeholder_m403', 'Claude Sonnet 5.5 (Low)'],
  ['model_placeholder_m35', 'Claude Sonnet 4.6 (Thinking)'],
  ['model_placeholder_m26', 'Claude Opus 4.6 (Thinking)'],
  ['model_openai_gpt_oss_120b_medium', 'GPT-OSS 120B (Medium)'],
]);

function routeCleanStr(v) {
  return typeof v === 'string' && v.trim()
    ? v.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 256)
    : '';
}

function routeFormatEffort(raw) {
  if (!raw || raw === 'n') return '';
  const clean = raw.toLowerCase();
  if (clean === 'xhigh') return 'XHigh';
  if (clean === 'extra-high') return 'Extra High';
  if (clean === 'extra-low') return 'Extra Low';
  if (clean === 'med') return 'Medium';
  return clean[0].toUpperCase() + clean.slice(1);
}

function routeIdentifyModel(model) {
  const clean = routeCleanStr(model);
  if (!clean) return null;
  const name = ROUTE_MODEL_ALIASES.get(clean.toLowerCase()) || clean;
  const cleaned = name
    .replace(/\s*\[\s*\d+(?:\.\d+)?\s*[km](?:-context)?\s*\]/gi, '')
    .replace(/(?:^|[\s_-])\d+(?:\.\d+)?\s*[km]-context(?=$|[\s_(-])/gi, ' ')
    .replace(/(?:^|[\s_-])(?:(?:100|128|200|256|400|512|1000|1024)k|[12]m)(?=$|[\s_(-])/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const normalized = cleaned
    .toLowerCase()
    .replace(/(\d)[._-](\d)/g, '$1.$2')
    .replace(/[\s()_]+/g, '-')
    .replace(/-+$/, '');
  let match = normalized.match(
    /^gemini-(3(?:\.\d+)?)-(flash-lite|flash|pro|ultra|lite)(?:-(n|xhigh|extra-high|extra|high|medium|low))?$/
  );
  if (match) {
    const fam = match[2].split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
    const eff = routeFormatEffort(match[3]);
    return { key: `gemini-${match[1]}-${match[2]}`, display: `Gemini ${match[1]} ${fam}${eff ? ` (${eff})` : ''}` };
  }
  match = normalized.match(/^gemini-(2\.5)-(flash-lite|flash|pro)(?:-(n|xhigh|extra-high|extra|high|medium|low))?$/);
  if (match) {
    const fam = match[2].split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
    const eff = routeFormatEffort(match[3]);
    return { key: `gemini-2.5-${match[2]}`, display: `Gemini 2.5 ${fam}${eff ? ` (${eff})` : ''}` };
  }
  match = normalized.match(
    /^gemini-(?:4-)?(neon|carbon|argon|hydrogen|helium|helix)(?:-(n|xhigh|extra-high|extra|high|medium|med|low|extra-low|minimal|max|thinking))?$/
  );
  if (match) {
    const fam = match[1][0].toUpperCase() + match[1].slice(1);
    const eff = routeFormatEffort(match[2]);
    return { key: `gemini-4-${match[1]}`, display: `Gemini 4 ${fam}${eff ? ` (${eff})` : ''}` };
  }
  match = normalized.match(
    /^gemini-4-(pro|flash|ultra|lite)(?:-(n|xhigh|extra-high|extra|high|medium|med|low|extra-low|minimal|max|thinking))?$/
  );
  if (match) {
    const fam = match[1][0].toUpperCase() + match[1].slice(1);
    const eff = routeFormatEffort(match[2]);
    return { key: `gemini-4-${match[1]}`, display: `Gemini 4 ${fam}${eff ? ` (${eff})` : ''}` };
  }
  match = normalized.match(/^gemini-4(?:\.\d+)?(?:-(n|xhigh|extra-high|extra|high|medium|med|low|extra-low|minimal|max|thinking))?$/);
  if (match) {
    const eff = routeFormatEffort(match[1]);
    return { key: 'gemini-4', display: `Gemini 4${eff ? ` (${eff})` : ''}` };
  }
  match = normalized.match(/^(?:gemini-pro-)?orchestrator(?:-(neon|carbon|argon|hydrogen|helium|helix))?$/);
  if (match) {
    return {
      key: 'orchestrator',
      display: `Orchestrator${match[1] ? ` (${match[1][0].toUpperCase() + match[1].slice(1)})` : ''}`,
    };
  }
  match = normalized.match(
    /^claude-(sonnet|opus|haiku|fable)-(\d+(?:\.\d+)?)(?:-(thinking|extra-high|xhigh|high|medium|low|max))?(?:-\d{8})?$/
  );
  if (match) {
    const tier = match[1][0].toUpperCase() + match[1].slice(1);
    const eff = routeFormatEffort(match[3]);
    return { key: `claude-${match[1]}-${match[2]}`, display: `Claude ${tier} ${match[2]}${eff ? ` (${eff})` : ''}` };
  }
  match = normalized.match(/^gpt-oss-120b(?:-(high|medium|low))?$/);
  if (match) {
    return {
      key: 'gpt-oss-120b',
      display: `GPT-OSS 120B${match[1] ? ` (${match[1][0].toUpperCase() + match[1].slice(1)})` : ''}`,
    };
  }
  match = normalized.match(
    /^(gpt-(?:4o|4\.1|5(?:\.\d+)?|6(?:\.\d+)?)(?:-(?:codex(?:-mini)?|mini|nano|pro|sol|astra))?|codex-mini|codex|o(?:1|3|4)(?:-mini|-pro)?)(?:-(xhigh|extra-high|high|medium|low))?$/
  );
  if (match) return { key: match[1], display: name };
  match = normalized.match(/^(minimax-m\d+|deepseek-[a-z0-9.]+)$/);
  if (match) return { key: match[1], display: name };
  return { key: null, display: name };
}

function routeModelFamilyOf(raw) {
  const info = routeIdentifyModel(raw);
  const s = (info?.display || String(raw || '')).toLowerCase();
  if (!s) return '';
  if (/claude|anthropic|sonnet|opus|haiku|fable/.test(s)) return 'claude';
  if (/gemini|orchestrator|neon|carbon|argon|hydrogen|helium|helix/.test(s)) return 'gemini';
  if (/gpt|openai|\bo[134]\b|codex/.test(s)) return 'openai';
  if (/deepseek/.test(s)) return 'deepseek';
  if (/minimax/.test(s)) return 'minimax';
  return '';
}

function routeCanonicalBase(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('ccs-')) {
    const idx = s.indexOf('--');
    if (idx > 0) s = s.slice(idx + 2);
  }
  const suffixRe =
    /(?:\s*\[\s*\d+(?:\.\d+)?\s*[km](?:-context)?\s*\]|\s*\((?:extra[\s_-]*(?:high|low)|x?high|medium|med|low|minimal|max|default|thinking)\)|[-_\s]+(?:extra[\s_-]*(?:high|low)|x?high|medium|med|low|minimal|max|default|thinking))$/i;
  let prev;
  do {
    prev = s;
    s = s.replace(suffixRe, '').trim();
  } while (s !== prev);
  return s.replace(/[^a-z0-9]+/g, ' ').trim();
}

function routeNormCompareBase(raw) {
  const s = routeCleanStr(raw).replace(/-\d{8}(?=$|\s|\[)/g, '');
  if (!s) return '';
  const info = routeIdentifyModel(s);
  return routeCanonicalBase(info?.display || s);
}

function isKnownPublicModelEnum(knownModelEnums, modelEnum) {
  if (!knownModelEnums || !modelEnum) return true;
  if (knownModelEnums instanceof Set) return knownModelEnums.size === 0 || knownModelEnums.has(modelEnum);
  if (knownModelEnums instanceof Map) {
    if (knownModelEnums.size === 0) return true;
    if (knownModelEnums.has(modelEnum)) return true;
    for (const v of knownModelEnums.values()) if (v === modelEnum) return true;
    return false;
  }
  if (Array.isArray(knownModelEnums)) return knownModelEnums.length === 0 || knownModelEnums.includes(modelEnum);
  const vals = Object.values(knownModelEnums);
  return vals.length === 0 || vals.includes(modelEnum) || Object.hasOwn(knownModelEnums, modelEnum);
}

/**
 * Zero-false-positive detector between UI-selected model and backend-routed model.
 * Ported & adapted from Obsidian Prism v1.0.9 (`pulse-dashboard/sidecars/panel/metrics.mjs`).
 */
export function detectRouteMismatch({
  selectedModel = null,
  routedModel = null,
  modelEnum = null,
  knownModelEnums = null,
  customMetadata = null,
  apiProvider = null,
} = {}) {
  const sel = routeCleanStr(selectedModel);
  const selFam = routeModelFamilyOf(sel);
  const routed = routeCleanStr(routedModel);
  const routedFam = routeModelFamilyOf(routed);
  const isStepGemini =
    routedFam === 'gemini' || (!routedFam && /GOOGLE_GEMINI/i.test(String(apiProvider || '')));
  if (
    selFam === 'gemini' &&
    !isStepGemini &&
    (customMetadata?.used_claude === 'true' ||
      customMetadata?.used_claude === true ||
      customMetadata?.used_non_gemini_model === 'true' ||
      customMetadata?.used_non_gemini_model === true)
  ) {
    return true;
  }
  const enumStr = routeCleanStr(modelEnum);
  if (enumStr && !/^\d+$/.test(enumStr) && !isKnownPublicModelEnum(knownModelEnums, enumStr)) {
    return true;
  }
  if (routed && GRAY_ROUTE_SUFFIX_RE.test(routed) && !(sel && GRAY_ROUTE_SUFFIX_RE.test(sel))) {
    return true;
  }
  if (!sel || !routed) return false;
  if (
    /^(?:auto|default|router|recommended|unknown|model #?\d+|\d+)$/i.test(sel) ||
    /^(?:auto|default|router|recommended|unknown|model #?\d+|\d+)$/i.test(routed)
  ) {
    return false;
  }
  const routedIdent = routeIdentifyModel(routed);
  if (!routedFam && !routedIdent?.key && !/(?:100|128|200|256|400|512|1000|1024)k|[12]m|-context/i.test(routed)) {
    return false;
  }
  if (selFam && routedFam && selFam !== routedFam) return true;
  const selBase = routeNormCompareBase(sel);
  const routedBase = routeNormCompareBase(routed);
  if (!selBase || !routedBase || selBase === routedBase) return false;
  if (selBase === 'gemini 4' && routedBase.startsWith('gemini 4 ')) {
    return false;
  }
  return true;
}

const THINKING_LEVEL_ALIAS_MAP = Object.freeze({
  off: 'off',
  none: 'off',
  disabled: 'off',
  minimal: 'minimal',
  min: 'minimal',
  'extra-low': 'minimal',
  'extra_low': 'minimal',
  'extra low': 'minimal',
  low: 'low',
  medium: 'medium',
  med: 'medium',
  mid: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  extra: 'xhigh',
  'extra-high': 'xhigh',
  'extra_high': 'xhigh',
  'extra high': 'xhigh',
  'very-high': 'xhigh',
  'very_high': 'xhigh',
  'very high': 'xhigh',
  max: 'max',
});

const THINKING_LABEL_SUFFIX_RE =
  /\(\s*(off|minimal|extra\s+low|low|medium|high|xhigh|extra\s+high|extra|max)(?:\s+thinking)?\s*\)\s*$/i;
const THINKING_SLUG_SUFFIX_RE =
  /(?:^|[-_])(xhigh|extra[-_]high|high|medium|low|extra[-_]low|minimal|max|off)$/i;

/**
 * 归一化推理/思考强度档位。
 *
 * @param {unknown} raw
 * @returns {'off'|'minimal'|'low'|'medium'|'high'|'xhigh'|'max'|''}
 */
export function normalizeThinkingLevel(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'boolean') return raw ? '' : 'off';
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 0) return 'off';
    if (raw <= 512) return 'minimal';
    if (raw <= 2048) return 'low';
    if (raw <= 8192) return 'medium';
    if (raw <= 20480) return 'high';
    return 'xhigh';
  }
  const s = String(raw)
    .trim()
    .replace(/^(?:EFFORT_LEVEL_|THINKING_LEVEL_|REASONING_EFFORT_|THINKING_EFFORT_)/i, '')
    .replace(/\s+thinking$/i, '')
    .toLowerCase();
  if (!s) return '';
  if (THINKING_LEVEL_ALIAS_MAP[s]) return THINKING_LEVEL_ALIAS_MAP[s];
  return '';
}

/**
 * 从模型展示名、模型 ID 或响应模型名中提取显式思考档位后缀。
 *
 * @param {...unknown} candidates
 * @returns {'off'|'minimal'|'low'|'medium'|'high'|'xhigh'|'max'|''}
 */
export function extractThinkingLevelFromLabel(...candidates) {
  for (const raw of candidates) {
    const str = String(raw || '').trim();
    if (!str) continue;
    const parenMatch = str.match(THINKING_LABEL_SUFFIX_RE);
    if (parenMatch) {
      const norm = normalizeThinkingLevel(parenMatch[1]);
      if (norm) return norm;
    }
    const slugMatch = str.match(THINKING_SLUG_SUFFIX_RE);
    if (slugMatch) {
      const norm = normalizeThinkingLevel(slugMatch[1]);
      if (norm) return norm;
    }
  }
  return '';
}

/**
 * 基于实际思考与回复 Token 占比反推思考档位（兜底）。
 *
 * @param {number} thinkingTokens
 * @param {number} responseTokens
 * @returns {'off'|'minimal'|'low'|'medium'|'high'|'xhigh'}
 */
export function inferThinkingLevelFromTokens(thinkingTokens, responseTokens) {
  const think = Math.max(0, Number(thinkingTokens) || 0);
  const resp = Math.max(0, Number(responseTokens) || 0);
  if (think <= 0) return 'off';
  const ratio = think / Math.max(1, think + resp);
  if (think < 120 && ratio < 0.15) return 'minimal';
  if (ratio < 0.3) return 'low';
  if (ratio < 0.55) return 'medium';
  if (ratio < 0.78) return 'high';
  return 'xhigh';
}

function extractThinkingLevelFromPlannerConfig(pc) {
  if (!pc || typeof pc !== 'object') return '';
  const explicitDisabled =
    pc.thinkingEnabled === false ||
    pc.enableThinking === false ||
    pc.includeThoughts === false ||
    pc.thinkingConfig?.includeThoughts === false ||
    pc.thinkingConfig?.enabled === false;
  if (explicitDisabled) return 'off';

  const stringFields = [
    pc.thinkingLevel,
    pc.effortLevel,
    pc.reasoningEffort,
    pc.thinkingEffort,
    pc.thinkingBudgetLevel,
    pc.modelConfig?.thinkingLevel,
    pc.modelConfig?.effortLevel,
    pc.modelConfig?.reasoningEffort,
    pc.thinkingConfig?.thinkingLevel,
    pc.thinkingConfig?.effortLevel,
    pc.thinkingConfig?.reasoningEffort,
  ];
  for (const f of stringFields) {
    const norm = normalizeThinkingLevel(f);
    if (norm) return norm;
  }

  const budgetFields = [
    pc.thinkingBudget,
    pc.thinkingBudgetTokens,
    pc.thinkingConfig?.thinkingBudget,
    pc.thinkingConfig?.budgetTokens,
    pc.modelConfig?.thinkingBudget,
  ];
  for (const b of budgetFields) {
    if (b !== undefined && b !== null && Number.isFinite(Number(b))) {
      const norm = normalizeThinkingLevel(Number(b));
      if (norm) return norm;
    }
  }
  return '';
}

/**
 * 将单个工具调用按行为意图归类为 `edit` / `read` / `exec` / `delegate` / `mcp` / `other`。
 *
 * @param {object} rawToolCall
 * @returns {'edit'|'read'|'exec'|'delegate'|'mcp'|'other'}
 */
export function classifyToolCategory(rawToolCall) {
  const rawName = String(
    rawToolCall?.name ||
      rawToolCall?.toolName ||
      rawToolCall?.function?.name ||
      ''
  ).trim();
  const nameLower = rawName.toLowerCase().replace(/^default_api:/, '');
  if (!nameLower) return 'other';
  if (nameLower.startsWith('mcp_') || nameLower === 'call_mcp_tool') {
    return 'mcp';
  }
  if (
    nameLower === 'edit_file' ||
    nameLower === 'replace_file_content' ||
    nameLower === 'multi_replace_file_content' ||
    nameLower === 'write_file' ||
    nameLower === 'write_to_file' ||
    nameLower === 'edit_notebook' ||
    nameLower === 'code_action' ||
    nameLower === 'create_file' ||
    nameLower === 'delete_file' ||
    nameLower === 'apply_patch'
  ) {
    return 'edit';
  }
  if (
    nameLower === 'run_command' ||
    nameLower === 'command_status' ||
    nameLower === 'send_command_input' ||
    nameLower === 'manage_task' ||
    nameLower === 'execute_command' ||
    nameLower === 'bash' ||
    nameLower === 'terminal'
  ) {
    return 'exec';
  }
  if (
    nameLower === 'invoke_subagent' ||
    nameLower === 'send_message' ||
    nameLower === 'manage_subagents' ||
    nameLower === 'define_subagent' ||
    nameLower === 'swarm' ||
    nameLower === 'post_message' ||
    nameLower === 'run_workflow'
  ) {
    return 'delegate';
  }
  if (
    nameLower === 'read_file' ||
    nameLower === 'view_file' ||
    nameLower === 'view_file_outline' ||
    nameLower === 'view_code_item' ||
    nameLower === 'read_notebook' ||
    nameLower === 'grep_search' ||
    nameLower === 'ripgrep' ||
    nameLower === 'find_by_name' ||
    nameLower === 'list_dir' ||
    nameLower === 'search_web' ||
    nameLower === 'read_url_content' ||
    nameLower === 'fetch_url' ||
    nameLower === 'read_board' ||
    nameLower === 'read_resource' ||
    nameLower === 'list_resources'
  ) {
    return 'read';
  }
  return 'other';
}

function isFailedToolResultRawStep(rawStep) {
  if (!rawStep || typeof rawStep !== 'object') return false;
  const stUpper = String(rawStep.status || '').trim().toUpperCase();
  if (
    stUpper === 'CORTEX_STEP_STATUS_ERROR' ||
    stUpper === 'CORTEX_STEP_STATUS_FAILED' ||
    stUpper === 'ERROR' ||
    stUpper === 'FAILED'
  ) {
    return true;
  }
  if (rawStep.toolResult?.isError === true || rawStep.metadata?.toolCall?.isError === true) {
    return true;
  }
  const cmdExit =
    rawStep.runCommand?.exitCode ??
    rawStep.commandStatus?.exitCode ??
    rawStep.toolResult?.exitCode;
  if (cmdExit !== undefined && cmdExit !== null && Number.isFinite(Number(cmdExit)) && Number(cmdExit) !== 0) {
    return true;
  }
  return false;
}

/**
 * 为按时间排列的同会话步骤序列标注缓存断裂点（`cacheBreak`）。
 * 仅在提示词 >= 8k 且缓存命中率相对上一步骤骤降（>= 30pp，或由 >= 40% 跌至 < 20%）时触发。
 *
 * @param {Array<object>} steps
 * @returns {Array<object>}
 */
export function annotateCacheBreaks(steps) {
  if (!Array.isArray(steps) || steps.length < 2) return steps;
  for (let i = 1; i < steps.length; i += 1) {
    const prev = steps[i - 1];
    const cur = steps[i];
    if (!prev || !cur || cur.isCompactionStep) continue;
    const prevIn = safeTokenCount(prev.inputTokens);
    const prevCache = safeTokenCount(prev.cacheReadTokens);
    const curIn = safeTokenCount(cur.inputTokens);
    const curCache = safeTokenCount(cur.cacheReadTokens);
    const prevPrompt = prevIn + prevCache;
    const curPrompt = curIn + curCache;
    if (prevPrompt < 8000 || curPrompt < 8000) continue;

    const prevHitPct = (prevCache / prevPrompt) * 100;
    const curHitPct = (curCache / curPrompt) * 100;
    const dropPp = prevHitPct - curHitPct;
    const isBreak = dropPp >= 30 || (prevHitPct >= 40 && curHitPct < 20);
    if (!isBreak) continue;

    const prevMs = Number(prev.createdAtMs) || 0;
    const curMs = Number(cur.createdAtMs) || 0;
    const gapSec =
      prevMs > 0 && curMs > prevMs ? Math.max(0, Math.round((curMs - prevMs) / 1000)) : 0;

    let cause = 'context_churn';
    if (prev.isCompactionStep) {
      cause = 'post_compaction';
    } else if (
      prev.modelKey &&
      cur.modelKey &&
      prev.modelKey !== 'unknown' &&
      cur.modelKey !== 'unknown' &&
      prev.modelKey !== cur.modelKey
    ) {
      cause = 'model_switch';
    } else if (gapSec >= 300) {
      cause = 'idle_ttl';
    }

    const wastedInputTokens = Math.min(
      curIn,
      Math.max(0, Math.round(curPrompt * (Math.max(0, dropPp) / 100)))
    );
    cur.cacheBreak = {
      isBreak: true,
      cause,
      gapSec,
      wastedInputTokens,
    };
  }
  return steps;
}

/** 纳入有效测速的最小请求总耗时阈值（0.5 秒），过滤极短请求因时钟抖动导致的速率失真 */
export const MIN_SPEED_DURATION_SECONDS = 0.5;

/** 纳入平均吞吐率（Mean TPS）统计的最小输出 Token 数阈值（50 Tokens），避免短回复被首字延迟主导 */
export const MIN_MEAN_OUTPUT_TOKENS = 50;

/**
 * 解析 ISO-8601 时间戳字符串为亚毫秒精度的浮点毫秒时间戳。
 * 标准 `Date.parse` 仅保留到整数毫秒，本函数额外提取小数部分以保留亚毫秒精度。
 *
 * @param {unknown} value ISO-8601 时间戳字符串
 * @returns {number} 毫秒时间戳（含小数部分），解析失败时返回 0
 */
export function parseIsoMs(value) {
  if (typeof value !== 'string' || !value) {
    return 0;
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    return 0;
  }
  const fraction = value.match(/\.(\d+)(?:Z|[+-]\d{2}:?\d{2})$/i);
  if (!fraction) {
    return ms;
  }
  return Math.floor(ms / 1000) * 1000 + Number(`0.${fraction[1]}`) * 1000;
}

/**
 * 解析 Protobuf Duration 格式字符串（如 `"0.85s"`）为非负秒数。
 *
 * @param {unknown} value 原始耗时字符串
 * @returns {number | null} 非负秒数（浮点数），无效时返回 null
 */
function duration(value) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?s$/.test(value)) {
    return null;
  }
  const n = Number(value.slice(0, -1));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * 校验输入值是否为合法的非负安全整数计数值（支持数字或纯数字字符串）。
 *
 * @param {unknown} value 待校验的 Token 计数值
 * @returns {boolean} 是否为合法非负安全整数
 */
function validCount(value) {
  const isNumericType =
    typeof value === 'number' ||
    (typeof value === 'string' && /^\d+$/.test(value));
  if (!isNumericType) {
    return false;
  }
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 0;
}

/**
 * 将原始 Token 计数值安全归一化为非负整数；对负数、NaN、Infinity、空数组/对象或非法字符串统一回退为 0。
 *
 * @param {unknown} value
 * @returns {number}
 */
function safeTokenCount(value) {
  if (validCount(value)) {
    return Number(value);
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const num = Number(value.trim());
    if (Number.isFinite(num) && num >= 0) {
      return Math.floor(num);
    }
  }
  return 0;
}

/**
 * 将 ISO-8601 时间戳解析为纳秒级 `BigInt` 时间戳。
 *
 * 为什么必须使用 `BigInt` 纳秒而非 `Number` 浮点数：
 * Unix 纪元纳秒时间戳数量级约为 `1.7e18`，已超出 IEEE-754 双精度浮点数 `Number.MAX_SAFE_INTEGER`（`9e15`）的精确表示范围。
 * 若直接转为 `Number` 或在毫秒级做四舍五入，原本 `499,999,999 ns`（499.999999ms）的请求会被舍入为 `0.500s`，
 * 从而错误跨过 `MIN_SPEED_DURATION_SECONDS`（0.5s）的有效性阈值。先以 `BigInt` 精确存储纳秒并做差，再将小差值转为 `Number`，可彻底消除精度丢失。
 *
 * @param {unknown} value ISO-8601 时间戳字符串
 * @returns {bigint | null} 纳秒级 BigInt 时间戳，格式不合法时返回 null
 */
function timestampNs(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const match = value.match(
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/
  );
  if (!match) {
    return null;
  }
  const ms = Date.parse(match[1] + match[3]);
  if (!Number.isFinite(ms)) {
    return null;
  }
  const nanosPart = BigInt((match[2] || '').padEnd(9, '0'));
  return BigInt(ms) * 1_000_000n + nanosPart;
}

/**
 * 计算请求开始与结束时间戳之间的精确秒数耗时。
 * 先在 `BigInt` 纳秒域内执行减法（`end - start`），再除以 `1e9` 转为浮点秒数，防止毫秒级舍入把 499.999ms 请求误判跨过 0.5s 阈值。
 *
 * @param {unknown} startValue 请求开始时间（`createdAt`）
 * @param {unknown} endValue 请求结束时间（`finishedGeneratingAt` 或 `completedAt`）
 * @returns {number | null} 精确到纳秒的请求耗时秒数，时间戳缺失或倒挂时返回 null
 */
function requestDuration(startValue, endValue) {
  const start = timestampNs(startValue);
  const end = timestampNs(endValue);
  if (start === null || end === null || start <= 0n || end < start) {
    return null;
  }
  return Number(end - start) / 1e9;
}

/**
 * 计算两个毫秒时间戳之间的経過秒数。
 *
 * @param {number} start 起始毫秒时间戳
 * @param {number} end 结束毫秒时间戳
 * @returns {number | null} 経過秒数，无效时返回 null
 */
function elapsed(start, end) {
  return start > 0 && end >= start ? (end - start) / 1000 : null;
}

/**
 * 基于 UTF-8 字节长度估算文本的 Token 数量（经验比例：约每 3 个 UTF-8 字节折合 1 个 Token，向上取整）。
 *
 * @param {unknown} text 待估算的原始文本
 * @returns {number} 估算的 Token 数量
 */
function estimateUtf8Tokens(text) {
  if (typeof text !== 'string' || !text) {
    return 0;
  }
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3);
}

/**
 * 根据系统提示词分块（Prompt Section）的名称或标题将其归类到具体的上下文子桶。
 *
 * @param {unknown} name 分块名称或标题
 * @returns {'skills' | 'userRules' | 'mcpTools' | 'systemPrompt'} 归属的上下文分类键名
 */
function classifyPromptSection(name, type = '') {
  const key = String(name || type || '')
    .trim()
    .toLowerCase()
    .replace(/^token_type_/, '')
    .replace(/[\s-]+/g, '_');
  if (key === 'skills' || key === 'skill') {
    return 'skills';
  }
  if (
    key === 'user_rules' ||
    key === 'user_rule' ||
    key === 'rules' ||
    key === 'rule'
  ) {
    return 'userRules';
  }
  if (
    key === 'mcp_servers' ||
    key === 'mcp_tools' ||
    key === 'mcp' ||
    key.startsWith('mcp_')
  ) {
    return 'mcpTools';
  }
  return 'systemPrompt';
}

/**
 * 判断某个工具项是否属于 MCP（Model Context Protocol）扩展工具或资源调用工具。
 *
 * @param {unknown} name 工具名称
 * @param {unknown} [source=''] 工具来源标识
 * @param {unknown} [type=''] 工具类型标识
 * @returns {boolean} 是否归属于 MCP 工具分类
 */
function isMcpToolItem(name, source = '', type = '') {
  const n = String(name || '').trim().toLowerCase();
  const src = String(source || '').toUpperCase();
  const t = String(type || '').toUpperCase();
  return (
    src.includes('MCP') ||
    t.includes('MCP') ||
    n.startsWith('mcp_') ||
    n.startsWith('mcp-') ||
    n === 'call_mcp_tool' ||
    n === 'list_mcp_resources' ||
    n === 'read_mcp_resource'
  );
}

/**
 * 识别 `TOKEN_TYPE_CHAT_MESSAGES` 子项（如 `"391: CHECKPOINT"`、`"404: GENERIC"`）所属的对话细分类型。
 *
 * @param {object} child
 * @returns {'checkpoint'|'assistant'|'subagent'|'userInput'|'toolResults'}
 */
function classifyChatMessageChild(child) {
  const rawName = String(child?.name || child?.type || '').trim().toUpperCase();
  const stepType = rawName.replace(/^\d+:\s*/, '');
  if (stepType.includes('CHECKPOINT') || stepType.includes('SUMMARY')) {
    return 'checkpoint';
  }
  if (
    stepType.includes('PLANNER_RESPONSE') ||
    stepType.includes('ASSISTANT') ||
    stepType.includes('MODEL')
  ) {
    return 'assistant';
  }
  if (stepType.includes('SYSTEM_MESSAGE') || stepType.includes('SUBAGENT')) {
    return 'subagent';
  }
  if (stepType.includes('USER_INPUT') || stepType === 'USER') {
    return 'userInput';
  }
  // GENERIC, VIEW_FILE, RUN_COMMAND, CODE_ACTION 等均为工具调用返回结果
  return 'toolResults';
}

/**
 * 根据 `messagePrompts` 条目的来源与内容特征将其归类到对话上下文的 5 个细分通道。
 *
 * @param {object} m
 * @returns {'toolResults'|'checkpoint'|'subagent'|'assistant'|'userInput'}
 */
function classifyMessagePrompt(m) {
  const text = String(m?.prompt ?? m?.content ?? '');
  const src = String(m?.source || '').toUpperCase();
  if (src.includes('TOOL')) {
    return 'toolResults';
  }
  if (text.startsWith('<CONTEXT_SUMMARY>')) {
    return 'checkpoint';
  }
  if (text.includes('<SYSTEM_MESSAGE>')) {
    return 'subagent';
  }
  if (src.includes('SYSTEM') || src.includes('ASSISTANT') || src.includes('MODEL')) {
    return 'assistant';
  }
  return 'userInput';
}

const CTX_DETAIL_MAX_ITEMS = 64;
const CTX_DETAIL_MAX_NAME_LEN = 72;
const CTX_DETAIL_MAX_SUBITEMS = 12;

function normalizeCtxDetailName(raw) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > CTX_DETAIL_MAX_NAME_LEN ? `${s.slice(0, CTX_DETAIL_MAX_NAME_LEN - 1)}…` : s;
}

function classifyCtxPathScope(rawPath) {
  const norm = String(rawPath || '').replace(/\\/g, '/').trim();
  if (!norm) return { scope: '', pluginName: '', fileName: '' };
  const lower = norm.toLowerCase();
  const segments = norm.split('/').filter(Boolean);
  const fileName = segments.length > 0 ? segments[segments.length - 1] : norm;
  if (lower.includes('/builtin/skills/') || lower.includes('/antigravity/builtin/')) {
    return { scope: 'builtin', pluginName: '', fileName };
  }
  const pluginMatch = norm.match(/\/plugins\/([^/]+)\//i);
  if (pluginMatch && pluginMatch[1]) {
    return { scope: 'plugin', pluginName: pluginMatch[1].trim(), fileName };
  }
  if (
    lower.includes('/.gemini/config/skills/') ||
    lower.includes('/.gemini/config/rules/') ||
    lower.includes('/.gemini/antigravity/skills/') ||
    lower.includes('/.gemini/antigravity/rules/')
  ) {
    return { scope: 'global', pluginName: '', fileName };
  }
  if (
    lower.includes('/.agents/') ||
    lower.includes('/.claude/') ||
    lower.includes('/.cursor/') ||
    lower.includes('/.windsurf/') ||
    lower.includes('/.gemini/rules/')
  ) {
    return { scope: 'workspace', pluginName: '', fileName };
  }
  return { scope: 'custom', pluginName: '', fileName };
}

function finalizeCtxDetailList(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return [];
  const list = rawItems
    .filter((item) => item && item.name)
    .sort((a, b) => (Number(b.tokens) || 0) - (Number(a.tokens) || 0) || a.name.localeCompare(b.name))
    .slice(0, CTX_DETAIL_MAX_ITEMS);
  return list;
}

function parseSkillsPromptDetails(promptSections, skillsTokens) {
  const skillSections = promptSections.filter(
    (s) => classifyPromptSection(s?.title ?? s?.name, s?.tokenType) === 'skills'
  );
  if (skillSections.length === 0) return [];
  const fullText = skillSections.map((s) => String(s?.content ?? s?.text ?? '')).join('\n');
  if (!fullText.trim()) return [];

  const totalBytes = Math.max(1, Buffer.byteLength(fullText, 'utf8'));
  const lines = fullText.split(/\r?\n/);
  const byName = new Map();
  let curEntry = null;
  let inList = !/available skills\s*:/i.test(fullText);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^<\/?skills>$/i.test(trimmed)) {
      curEntry = null;
      continue;
    }
    if (/^available skills\s*:/i.test(trimmed)) {
      inList = true;
      curEntry = null;
      continue;
    }
    if (!inList) continue;

    const mWithPath = /^\s*-\s+([^\s(:][^(:]*?)\s*\(([^)]+)\)\s*:(.*)$/.exec(rawLine);
    const mPlain = !mWithPath ? /^\s*-\s+([^:\r\n]{1,72})\s*:(.*)$/.exec(rawLine) : null;
    if (mWithPath || mPlain) {
      const name = normalizeCtxDetailName((mWithPath || mPlain)[1]);
      if (!name) {
        curEntry = null;
        continue;
      }
      const pathStr = mWithPath ? mWithPath[2].trim() : '';
      const info = classifyCtxPathScope(pathStr);
      const lineBytes = Buffer.byteLength(rawLine, 'utf8') + 1;
      const existing = byName.get(name);
      if (existing) {
        existing.bytes += lineBytes;
        curEntry = existing;
      } else {
        curEntry = {
          name,
          bytes: lineBytes,
          scope: info.scope,
          ...(info.pluginName ? { pluginName: normalizeCtxDetailName(info.pluginName) } : {}),
        };
        byName.set(name, curEntry);
      }
    } else if (curEntry && !/^\s*-\s+/.test(rawLine)) {
      curEntry.bytes += Buffer.byteLength(rawLine, 'utf8') + 1;
    }
  }

  if (byName.size === 0) return [];
  const entries = Array.from(byName.values());
  const weightSum = entries.reduce((sum, item) => sum + item.bytes, 0);
  const denom = Math.max(totalBytes, weightSum, 1);
  return finalizeCtxDetailList(
    entries.map((item) => {
      const tokens =
        skillsTokens > 0
          ? Math.max(1, Math.round((item.bytes / denom) * skillsTokens))
          : Math.max(1, Math.ceil(item.bytes / 3));
      return {
        name: item.name,
        tokens,
        ...(item.scope ? { scope: item.scope } : {}),
        ...(item.pluginName ? { pluginName: item.pluginName } : {}),
      };
    })
  );
}

function parseUserRulesPromptDetails(promptSections, groups, userRulesTokens) {
  const ruleSections = promptSections.filter(
    (s) => classifyPromptSection(s?.title ?? s?.name, s?.tokenType) === 'userRules'
  );
  const byKey = new Map();
  let totalBytes = 0;

  for (const sec of ruleSections) {
    const content = String(sec?.content ?? sec?.text ?? '');
    if (!content.trim()) continue;
    totalBytes += Buffer.byteLength(content, 'utf8');
    let cursor = 0;
    let foundRuleTag = false;
    while (cursor < content.length) {
      const openStart = content.indexOf('<RULE[', cursor);
      if (openStart < 0) break;
      const openEnd = content.indexOf(']>', openStart + 6);
      if (openEnd < 0) break;
      const ruleId = content.slice(openStart + 6, openEnd).trim();
      const closeTag = `</RULE[${ruleId}]>`;
      const closeStart = content.indexOf(closeTag, openEnd + 2);
      const blockEnd = closeStart >= 0 ? closeStart + closeTag.length : content.length;
      cursor = blockEnd;
      if (!ruleId) continue;
      foundRuleTag = true;

      const blockBytes = Math.max(1, Buffer.byteLength(content.slice(openStart, blockEnd), 'utf8'));
      let name = '';
      let scope = '';
      let pluginName = '';
      if (ruleId.toLowerCase() === 'user_global') {
        name = 'user_global';
        scope = 'global';
      } else {
        const info = classifyCtxPathScope(ruleId);
        scope = info.scope;
        pluginName = info.pluginName;
        name = normalizeCtxDetailName(
          info.scope === 'plugin' && info.pluginName && info.fileName
            ? `${info.pluginName}/${info.fileName}`
            : info.fileName || ruleId
        );
      }
      const key = `${scope}:${name}`;
      const prev = byKey.get(key);
      if (prev) {
        prev.bytes += blockBytes;
      } else {
        byKey.set(key, {
          name,
          bytes: blockBytes,
          ...(scope ? { scope } : {}),
          ...(pluginName ? { pluginName: normalizeCtxDetailName(pluginName) } : {}),
        });
      }
    }
    if (!foundRuleTag) {
      const secTitle = normalizeCtxDetailName(sec?.title ?? sec?.name);
      const lowerTitle = secTitle.toLowerCase();
      if (secTitle && lowerTitle !== 'user_rules' && lowerTitle !== 'rules') {
        const bytes = Math.max(1, Buffer.byteLength(content, 'utf8'));
        const prev = byKey.get(secTitle);
        if (prev) prev.bytes += bytes;
        else byKey.set(secTitle, { name: secTitle, bytes });
      }
    }
  }

  if (byKey.size === 0 && Array.isArray(groups)) {
    const exactItems = [];
    for (const g of groups) {
      const gType = String(g?.type || '').toUpperCase();
      const gName = String(g?.name || '').trim().toLowerCase();
      if (
        gType === 'TOKEN_TYPE_RULES' ||
        gType === 'TOKEN_TYPE_USER_RULES' ||
        gName === 'rules' ||
        gName === 'user rules' ||
        gName === 'user_rules'
      ) {
        const children = Array.isArray(g?.children) ? g.children : [];
        for (const c of children) {
          const cName = normalizeCtxDetailName(c?.name ?? c?.title);
          const lower = cName.toLowerCase();
          const tok = Math.max(0, Math.round(Number(c?.numTokens || 0)));
          if (cName && tok > 0 && lower !== 'user_rules' && lower !== 'rules') {
            exactItems.push({ name: cName, tokens: tok, exact: true });
          }
        }
      }
    }
    return finalizeCtxDetailList(exactItems);
  }

  if (byKey.size === 0) return [];
  const entries = Array.from(byKey.values());
  const weightSum = entries.reduce((sum, item) => sum + item.bytes, 0);
  const denom = Math.max(totalBytes, weightSum, 1);
  return finalizeCtxDetailList(
    entries.map((item) => {
      const tokens =
        userRulesTokens > 0
          ? Math.max(1, Math.round((item.bytes / denom) * userRulesTokens))
          : Math.max(1, Math.ceil(item.bytes / 3));
      return {
        name: item.name,
        tokens,
        ...(item.scope ? { scope: item.scope } : {}),
        ...(item.pluginName ? { pluginName: item.pluginName } : {}),
      };
    })
  );
}

function parseMcpPromptDetails(promptSections, tools, groups, mcpToolsTokens) {
  const servers = new Map();
  const ensureServer = (rawName) => {
    const name = normalizeCtxDetailName(rawName);
    if (!name || /^<[^>]+>$/.test(name)) return null;
    let entry = servers.get(name);
    if (!entry) {
      entry = { name, bytes: 0, exactTokens: 0, toolNames: new Set() };
      servers.set(name, entry);
    }
    return entry;
  };

  let promptTotalBytes = 0;
  const mcpSections = promptSections.filter(
    (s) => classifyPromptSection(s?.title ?? s?.name, s?.tokenType) === 'mcpTools'
  );
  for (const sec of mcpSections) {
    const rawContent = String(sec?.content ?? sec?.text ?? '');
    if (!rawContent.trim()) continue;
    promptTotalBytes += Buffer.byteLength(rawContent, 'utf8');
    // 剔除格式示例代码块（如 ```\n# <serverName>\nEager:\n<toolName>\n```），避免误识别示例占位符
    const stripped = rawContent.replace(/```[\s\S]*?```/g, '');
    const lines = stripped.split(/\r?\n/);
    let curServer = null;
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || /^<\/?mcp_servers>$/i.test(trimmed)) continue;
      const headMatch = /^#\s+(.+?)\s*$/.exec(trimmed);
      if (headMatch) {
        curServer = ensureServer(headMatch[1]);
        if (curServer) curServer.bytes += Buffer.byteLength(rawLine, 'utf8') + 1;
        continue;
      }
      if (!curServer) continue;
      if (/^(?:eager|lazy)\s*:$/i.test(trimmed)) {
        curServer.bytes += Buffer.byteLength(rawLine, 'utf8') + 1;
        continue;
      }
      const toolName = normalizeCtxDetailName(trimmed.replace(/^-\s+/, ''));
      if (toolName && !/^<[^>]+>$/.test(toolName)) {
        curServer.toolNames.add(toolName);
        curServer.bytes += Buffer.byteLength(rawLine, 'utf8') + 1;
      }
    }
  }

  const exactToolTokens = new Map();
  if (Array.isArray(groups)) {
    for (const g of groups) {
      const gType = String(g?.type || '').toUpperCase();
      const gName = String(g?.name || '').trim().toLowerCase();
      const isToolsOrMcp =
        gType === 'TOKEN_TYPE_TOOLS' ||
        gType === 'TOKEN_TYPE_MCP_TOOLS' ||
        gName === 'tools' ||
        gType.includes('MCP');
      if (!isToolsOrMcp) continue;
      const children = Array.isArray(g?.children) ? g.children : [];
      for (const c of children) {
        const cName = String(c?.name || '').trim();
        const cLower = cName.toLowerCase();
        if (!cName || cLower === 'mcp_servers' || cLower === 'mcp_tools') continue;
        if (isMcpToolItem(cName, c?.source || g?.source, c?.type || g?.type)) {
          const tok = Math.max(0, Math.round(Number(c?.numTokens || 0)));
          if (tok > 0) exactToolTokens.set(cName, (exactToolTokens.get(cName) || 0) + tok);
        }
      }
    }
  }

  const matchedToolNames = new Set();
  for (const t of tools) {
    const tName = String(t?.name || '').trim();
    const srvName = String(t?.serverName || '').trim();
    const isMcp = Boolean(srvName) || isMcpToolItem(tName, t?.source, t?.type);
    if (!isMcp || !tName) continue;
    const entry = ensureServer(srvName || tName);
    if (!entry) continue;
    entry.toolNames.add(normalizeCtxDetailName(tName));
    matchedToolNames.add(tName);
    const exactTok = exactToolTokens.get(tName) || 0;
    if (exactTok > 0) {
      entry.exactTokens += exactTok;
    } else {
      const rawText = `${tName}${t?.description || ''}${t?.jsonSchemaString || ''}`;
      entry.bytes += Buffer.byteLength(rawText, 'utf8');
    }
  }

  for (const [toolName, tok] of exactToolTokens.entries()) {
    if (matchedToolNames.has(toolName)) continue;
    const entry = ensureServer(toolName);
    if (entry) entry.exactTokens += tok;
  }

  if (servers.size === 0) return [];
  const list = Array.from(servers.values());
  const totalExact = list.reduce((sum, s) => sum + s.exactTokens, 0);
  const remainingTokens = Math.max(0, mcpToolsTokens - totalExact);
  const byteSum = list.reduce((sum, s) => sum + s.bytes, 0);
  const byteDenom = Math.max(promptTotalBytes, byteSum, 1);

  return finalizeCtxDetailList(
    list.map((s) => {
      const estFromBytes =
        remainingTokens > 0 && s.bytes > 0
          ? Math.max(1, Math.round((s.bytes / byteDenom) * remainingTokens))
          : 0;
      const tokens = s.exactTokens > 0 ? s.exactTokens + estFromBytes : estFromBytes;
      const toolList = Array.from(s.toolNames);
      return {
        name: s.name,
        tokens,
        ...(s.exactTokens > 0 && estFromBytes === 0 ? { exact: true } : {}),
        ...(toolList.length > 0
          ? {
              toolCount: toolList.length,
              subItems: toolList.slice(0, CTX_DETAIL_MAX_SUBITEMS),
            }
          : {}),
      };
    })
  );
}

function parseSystemToolsDetails(groups, tools) {
  const byName = new Map();
  let usedOfficial = false;
  if (Array.isArray(groups)) {
    for (const g of groups) {
      const gType = String(g?.type || '').toUpperCase();
      const gName = String(g?.name || '').trim().toLowerCase();
      if (gType !== 'TOKEN_TYPE_TOOLS' && gName !== 'tools') continue;
      const children = Array.isArray(g?.children) ? g.children : [];
      for (const c of children) {
        const name = normalizeCtxDetailName(c?.name ?? c?.title);
        if (!name || isMcpToolItem(name, c?.source || g?.source, c?.type || g?.type)) continue;
        const tok = Math.max(0, Math.round(Number(c?.numTokens || 0)));
        if (tok <= 0) continue;
        usedOfficial = true;
        byName.set(name, (byName.get(name) || 0) + tok);
      }
    }
  }
  if (!usedOfficial && Array.isArray(tools) && tools.length > 0) {
    for (const t of tools) {
      const name = normalizeCtxDetailName(t?.name);
      if (!name || t?.serverName || isMcpToolItem(name, t?.source, t?.type)) continue;
      const rawText = `${t?.name || ''}${t?.description || ''}${t?.jsonSchemaString || ''}`;
      const tok =
        Number.isFinite(Number(t?.numTokens)) && Number(t?.numTokens) > 0
          ? Math.round(Number(t.numTokens))
          : estimateUtf8Tokens(rawText);
      if (tok <= 0) continue;
      byName.set(name, (byName.get(name) || 0) + tok);
    }
  }
  if (byName.size === 0) return [];
  return finalizeCtxDetailList(
    Array.from(byName.entries()).map(([name, tokens]) => ({
      name,
      tokens,
      ...(usedOfficial ? { exact: true } : {}),
    }))
  );
}

function parseSystemPromptDetails(groups, promptSections) {
  const byName = new Map();
  let usedOfficial = false;
  if (Array.isArray(groups)) {
    for (const g of groups) {
      const gType = String(g?.type || '').toUpperCase();
      const gName = String(g?.name || '').trim().toLowerCase();
      const gTokens = Math.max(0, Math.round(Number(g?.numTokens || 0)));
      const children = Array.isArray(g?.children) ? g.children : [];
      if (gType === 'TOKEN_TYPE_SYSTEM_PROMPT' || gName === 'system prompt') {
        for (const c of children) {
          const name = normalizeCtxDetailName(c?.name ?? c?.title);
          if (!name || classifyPromptSection(name, c?.type) !== 'systemPrompt') continue;
          const tok = Math.max(0, Math.round(Number(c?.numTokens || 0)));
          if (tok <= 0) continue;
          usedOfficial = true;
          byName.set(name, (byName.get(name) || 0) + tok);
        }
      } else if (
        gType === 'TOKEN_TYPE_SUBAGENTS' ||
        gType === 'TOKEN_TYPE_PLUGINS' ||
        gName === 'subagents' ||
        gName === 'plugins' ||
        gName === 'featured plugins' ||
        gName === 'featured_plugins'
      ) {
        if (children.length > 0) {
          for (const c of children) {
            const name = normalizeCtxDetailName(c?.name ?? c?.title);
            const tok = Math.max(0, Math.round(Number(c?.numTokens || 0)));
            if (!name || tok <= 0) continue;
            usedOfficial = true;
            byName.set(name, (byName.get(name) || 0) + tok);
          }
        } else if (gTokens > 0) {
          const name = normalizeCtxDetailName(g?.name || gType.replace(/^TOKEN_TYPE_/i, '').toLowerCase());
          if (name) {
            usedOfficial = true;
            byName.set(name, (byName.get(name) || 0) + gTokens);
          }
        }
      }
    }
  }
  if (!usedOfficial && Array.isArray(promptSections) && promptSections.length > 0) {
    for (const s of promptSections) {
      if (classifyPromptSection(s?.title ?? s?.name, s?.tokenType) !== 'systemPrompt') continue;
      const name = normalizeCtxDetailName(s?.title ?? s?.name);
      const tok =
        Number.isFinite(Number(s?.numTokens)) && Number(s?.numTokens) > 0
          ? Math.round(Number(s.numTokens))
          : estimateUtf8Tokens(s?.content ?? s?.text ?? '');
      if (!name || tok <= 0) continue;
      byName.set(name, (byName.get(name) || 0) + tok);
    }
  }
  if (byName.size === 0) return [];
  return finalizeCtxDetailList(
    Array.from(byName.entries()).map(([name, tokens]) => ({
      name,
      tokens,
      ...(usedOfficial ? { exact: true } : {}),
    }))
  );
}

function extractContextChannelDetails({
  groups,
  promptSections,
  tools,
  skillsTokens,
  userRulesTokens,
  mcpToolsTokens,
}) {
  const details = {};
  const skills = parseSkillsPromptDetails(promptSections, skillsTokens);
  if (skills.length > 0) details.skills = skills;
  const userRules = parseUserRulesPromptDetails(promptSections, groups, userRulesTokens);
  if (userRules.length > 0) details.userRules = userRules;
  const mcpTools = parseMcpPromptDetails(promptSections, tools, groups, mcpToolsTokens);
  if (mcpTools.length > 0) details.mcpTools = mcpTools;
  const systemTools = parseSystemToolsDetails(groups, tools);
  if (systemTools.length > 0) details.systemTools = systemTools;
  const systemPrompt = parseSystemPromptDetails(groups, promptSections);
  if (systemPrompt.length > 0) details.systemPrompt = systemPrompt;
  return Object.keys(details).length > 0 ? details : null;
}

/**
 * 从 `chatModel` 元数据中提取并拆解 10 大上下文 Token 构成分类：
 * - `systemPromptTokens`：核心系统提示词
 * - `userRulesTokens`：用户自定义全局/工作区规则
 * - `skillsTokens`：已注入的 Skills 指令说明
 * - `systemToolsTokens`：内置系统工具定义
 * - `mcpToolsTokens`：MCP 外部服务器工具与资源定义
 * - `checkpointTokens`：上下文压缩摘要（Checkpoint）
 * - `userInputTokens`：用户输入消息
 * - `assistantTokens`：主代理回复与思考
 * - `subagentTokens`：子代理汇报消息
 * - `toolResultsTokens`：工具执行返回结果
 *
 * @param {object} chat `generatorMetadata.chatModel` 对象
 * @returns {object | null} 上下文 Token 构成明细，无任何可用元数据时返回 null
 */
export function extractContextBreakdown(chat) {
  if (!chat || typeof chat !== 'object') {
    return null;
  }
  const tb = chat?.chatStartMetadata?.contextWindowMetadata?.tokenBreakdown;
  const groups = Array.isArray(tb?.groups) ? tb.groups : [];
  const promptSections = Array.isArray(chat?.promptSections)
    ? chat.promptSections
    : [];
  const tools = Array.isArray(chat?.tools) ? chat.tools : [];
  const messagePrompts = Array.isArray(chat?.messagePrompts)
    ? chat.messagePrompts
    : [];

  if (
    !groups.length &&
    !promptSections.length &&
    !tools.length &&
    !messagePrompts.length
  ) {
    return null;
  }

  let userInputTokens = 0;
  let assistantTokens = 0;
  let toolResultsTokens = 0;
  let subagentTokens = 0;
  let checkpointTokens = 0;
  let systemToolsTokens = 0;
  let mcpToolsTokens = 0;
  let skillsTokens = 0;
  let systemPromptTokens = 0;
  let userRulesTokens = 0;

  let hasPromptGroup = false;
  let hasToolsGroup = false;
  let hasMessagesGroup = false;

  // 第一阶段：从原生 tokenBreakdown.groups 树状结构中提取并拆分 10 大上下文分类
  for (const g of groups) {
    const gType = String(g?.type || '').toUpperCase();
    const gName = String(g?.name || '').trim().toLowerCase();
    const gSource = String(g?.source || '').toUpperCase();
    const gTokens = Math.max(0, Number(g?.numTokens || 0));
    const children = Array.isArray(g?.children) ? g.children : [];

    if (gType === 'TOKEN_TYPE_SYSTEM_PROMPT' || gName === 'system prompt') {
      hasPromptGroup = true;
      if (children.length > 0) {
        let childSum = 0;
        for (const c of children) {
          const tok = Math.max(0, Number(c?.numTokens || 0));
          childSum += tok;
          const bucket = classifyPromptSection(c?.name ?? c?.title, c?.type);
          if (bucket === 'skills') {
            skillsTokens += tok;
          } else if (bucket === 'userRules') {
            userRulesTokens += tok;
          } else if (bucket === 'mcpTools') {
            mcpToolsTokens += tok;
          } else {
            systemPromptTokens += tok;
          }
        }
        if (gTokens > childSum) {
          systemPromptTokens += gTokens - childSum;
        }
      } else {
        systemPromptTokens += gTokens;
      }
    } else if (
      gType === 'TOKEN_TYPE_SKILLS' ||
      gName === 'skills' ||
      gName === 'skill'
    ) {
      hasPromptGroup = true;
      skillsTokens += gTokens;
    } else if (
      gType === 'TOKEN_TYPE_RULES' ||
      gType === 'TOKEN_TYPE_USER_RULES' ||
      gName === 'rules' ||
      gName === 'user rules' ||
      gName === 'user_rules'
    ) {
      hasPromptGroup = true;
      userRulesTokens += gTokens;
    } else if (
      gType === 'TOKEN_TYPE_SUBAGENTS' ||
      gType === 'TOKEN_TYPE_PLUGINS' ||
      gName === 'subagents' ||
      gName === 'plugins' ||
      gName === 'featured plugins' ||
      gName === 'featured_plugins'
    ) {
      hasPromptGroup = true;
      systemPromptTokens += gTokens;
    } else if (
      gType === 'TOKEN_TYPE_TOOLS' ||
      gName === 'tools' ||
      gType.includes('MCP') ||
      gSource.includes('MCP')
    ) {
      hasToolsGroup = true;
      if (children.length > 0) {
        let childSum = 0;
        for (const c of children) {
          const tok = Math.max(0, Number(c?.numTokens || 0));
          childSum += tok;
          if (
            isMcpToolItem(c?.name, c?.source || g?.source, c?.type || g?.type)
          ) {
            mcpToolsTokens += tok;
          } else {
            systemToolsTokens += tok;
          }
        }
        if (gTokens > childSum) {
          if (isMcpToolItem(g?.name, g?.source, g?.type)) {
            mcpToolsTokens += gTokens - childSum;
          } else {
            systemToolsTokens += gTokens - childSum;
          }
        }
      } else if (isMcpToolItem(g?.name, g?.source, g?.type)) {
        mcpToolsTokens += gTokens;
      } else {
        systemToolsTokens += gTokens;
      }
    } else if (
      gType === 'TOKEN_TYPE_CHAT_MESSAGES' ||
      gName === 'chat messages' ||
      gName === 'messages'
    ) {
      hasMessagesGroup = true;
      if (children.length > 0) {
        let childSum = 0;
        for (const c of children) {
          const tok = Math.max(0, Number(c?.numTokens || 0));
          childSum += tok;
          const msgBucket = classifyChatMessageChild(c);
          if (msgBucket === 'checkpoint') {
            checkpointTokens += tok;
          } else if (msgBucket === 'assistant') {
            assistantTokens += tok;
          } else if (msgBucket === 'subagent') {
            subagentTokens += tok;
          } else if (msgBucket === 'userInput') {
            userInputTokens += tok;
          } else {
            toolResultsTokens += tok;
          }
        }
        if (gTokens > childSum) {
          userInputTokens += gTokens - childSum;
        }
      } else if (messagePrompts.length > 0) {
        const mpBuckets = {
          userInput: 0,
          assistant: 0,
          toolResults: 0,
          subagent: 0,
          checkpoint: 0,
        };
        let mpSum = 0;
        for (const m of messagePrompts) {
          const text = String(m?.prompt ?? m?.content ?? '');
          const tok =
            Number.isFinite(Number(m?.numTokens)) && Number(m?.numTokens) >= 0
              ? Number(m.numTokens)
              : estimateUtf8Tokens(text);
          const bucketKey = classifyMessagePrompt(m);
          mpBuckets[bucketKey] += tok;
          mpSum += tok;
        }
        if (gTokens > 0 && mpSum > 0) {
          const keys = ['userInput', 'assistant', 'toolResults', 'subagent', 'checkpoint'];
          const scaled = {};
          let assigned = 0;
          let largestKey = 'userInput';
          for (const k of keys) {
            if (mpBuckets[k] > mpBuckets[largestKey]) largestKey = k;
            scaled[k] = mpBuckets[k] > 0 ? Math.floor((mpBuckets[k] * gTokens) / mpSum) : 0;
            assigned += scaled[k];
          }
          scaled[largestKey] += Math.max(0, gTokens - assigned);
          userInputTokens += scaled.userInput;
          assistantTokens += scaled.assistant;
          toolResultsTokens += scaled.toolResults;
          subagentTokens += scaled.subagent;
          checkpointTokens += scaled.checkpoint;
        } else if (mpSum > 0) {
          userInputTokens += mpBuckets.userInput;
          assistantTokens += mpBuckets.assistant;
          toolResultsTokens += mpBuckets.toolResults;
          subagentTokens += mpBuckets.subagent;
          checkpointTokens += mpBuckets.checkpoint;
        } else if (gTokens > 0) {
          userInputTokens += gTokens;
        }
      } else if (gTokens > 0) {
        userInputTokens += gTokens;
      }
    } else if (gTokens > 0) {
      // 兜底接收未来新增的顶层提示词分组，确保 tokenBreakdown.groups 不丢任何分组
      hasPromptGroup = true;
      const fallbackBucket = classifyPromptSection(g?.name, g?.type);
      if (fallbackBucket === 'skills') {
        skillsTokens += gTokens;
      } else if (fallbackBucket === 'userRules') {
        userRulesTokens += gTokens;
      } else if (fallbackBucket === 'mcpTools') {
        mcpToolsTokens += gTokens;
      } else {
        systemPromptTokens += gTokens;
      }
    }
  }

  // 第二阶段（A）：当 groups 缺失系统提示词分组时，回退到 promptSections 按显式 token 或 UTF-8 字节数（byteLength / 3）估算
  if (!hasPromptGroup && promptSections.length > 0) {
    for (const s of promptSections) {
      const tok =
        Number.isFinite(Number(s?.numTokens)) && Number(s?.numTokens) >= 0
          ? Number(s.numTokens)
          : estimateUtf8Tokens(s?.content ?? s?.text ?? '');
      const bucket = classifyPromptSection(s?.title ?? s?.name);
      if (bucket === 'skills') {
        skillsTokens += tok;
      } else if (bucket === 'userRules') {
        userRulesTokens += tok;
      } else if (bucket === 'mcpTools') {
        mcpToolsTokens += tok;
      } else {
        systemPromptTokens += tok;
      }
    }
  }

  // 第二阶段（B）：当 groups 缺失工具分组时，回退到 tools 列表拼接名称、描述与 JSON Schema 估算
  if (!hasToolsGroup && tools.length > 0) {
    for (const t of tools) {
      const rawText = `${t?.name || ''}${t?.description || ''}${t?.jsonSchemaString || ''}`;
      const tok =
        Number.isFinite(Number(t?.numTokens)) && Number(t?.numTokens) >= 0
          ? Number(t.numTokens)
          : estimateUtf8Tokens(rawText);
      if (isMcpToolItem(t?.name, t?.source, t?.type)) {
        mcpToolsTokens += tok;
      } else {
        systemToolsTokens += tok;
      }
    }
  }

  // 第二阶段（C）：当 groups 缺失对话消息分组时，回退到 messagePrompts 列表按来源与内容特征分类估算
  if (!hasMessagesGroup && messagePrompts.length > 0) {
    for (const m of messagePrompts) {
      const text = String(m?.prompt ?? m?.content ?? '');
      const tok =
        Number.isFinite(Number(m?.numTokens)) && Number(m?.numTokens) >= 0
          ? Number(m.numTokens)
          : estimateUtf8Tokens(text);
      const bucketKey = classifyMessagePrompt(m);
      if (bucketKey === 'toolResults') {
        toolResultsTokens += tok;
      } else if (bucketKey === 'checkpoint') {
        checkpointTokens += tok;
      } else if (bucketKey === 'subagent') {
        subagentTokens += tok;
      } else if (bucketKey === 'assistant') {
        assistantTokens += tok;
      } else {
        userInputTokens += tok;
      }
    }
  }

  const messagesTokens =
    userInputTokens +
    assistantTokens +
    toolResultsTokens +
    subagentTokens +
    checkpointTokens;

  const totalTokens =
    messagesTokens +
    systemToolsTokens +
    mcpToolsTokens +
    skillsTokens +
    systemPromptTokens +
    userRulesTokens;

  const details = extractContextChannelDetails({
    groups,
    promptSections,
    tools,
    skillsTokens,
    userRulesTokens,
    mcpToolsTokens,
  });

  return {
    messagesTokens,
    userInputTokens,
    assistantTokens,
    toolResultsTokens,
    subagentTokens,
    checkpointTokens,
    systemToolsTokens,
    mcpToolsTokens,
    skillsTokens,
    systemPromptTokens,
    userRulesTokens,
    totalTokens,
    ...(details ? { details } : {}),
  };
}

const ANOMALY_SEVERITY_PRIORITY = Object.freeze({
  rate_limit: 9,
  auth_or_model: 8,
  timeout: 7,
  capacity: 6,
  disconnect: 5,
  upstream: 4,
  model_output: 3,
  safety: 2,
  error: 1,
  canceled: 0,
});

/**
 * 将模型调用重试、超时或错误文本归类为标准化异常类型。
 *
 * @param {string} [rawError='']
 * @param {{ reasonCode?: number, errorCode?: number, isCanceled?: boolean }} [opts]
 * @returns {'timeout'|'rate_limit'|'capacity'|'disconnect'|'upstream'|'model_output'|'safety'|'auth_or_model'|'canceled'|'error'}
 */
export function classifyStepAnomalyError(
  rawError = '',
  { reasonCode = 0, errorCode = 0, isCanceled = false } = {}
) {
  const s = String(rawError || '').trim();
  if (isCanceled || /context canceled by user|stream reading error:\s*context canceled/i.test(s)) {
    return 'canceled';
  }
  if (reasonCode === 2 || /model output error|model produced invalid output|invalid tool call/i.test(s)) {
    return 'model_output';
  }
  if (
    errorCode === 429 ||
    /\b429\b|RESOURCE_EXHAUSTED|quota reached|rate.?limit/i.test(s)
  ) {
    return 'rate_limit';
  }
  if (
    /stream idle timeout|TLS handshake timeout|i\/o timeout|context deadline exceeded|\btimeout\b/i.test(
      s
    )
  ) {
    return 'timeout';
  }
  if (
    errorCode === 503 ||
    /\b503\b|UNAVAILABLE|No capacity available|overloaded|high demand/i.test(s)
  ) {
    return 'capacity';
  }
  if (
    /wsarecv|wsasend|forcibly closed|connection reset|broken pipe|ECONNRESET|unexpected EOF|:\s*EOF\b|The stream was interrupted|no such host|dial tcp|tls:|bad record MAC/i.test(
      s
    )
  ) {
    return 'disconnect';
  }
  if (/safety filter|content safety|sensitive words/i.test(s)) {
    return 'safety';
  }
  if (
    errorCode === 500 ||
    errorCode === 502 ||
    errorCode === 504 ||
    /\b(?:500|502|504)\b|\bINTERNAL\b|BAD_GATEWAY/i.test(s)
  ) {
    return 'upstream';
  }
  if (
    errorCode === 400 ||
    errorCode === 401 ||
    errorCode === 403 ||
    errorCode === 404 ||
    /\b(?:400|401|403|404)\b|PERMISSION_DENIED|UNAUTHENTICATED|FAILED_PRECONDITION|NOT_FOUND|unknown model|unsupported mime/i.test(
      s
    )
  ) {
    return 'auth_or_model';
  }
  return 'error';
}

function cleanAnomalyErrorExcerpt(rawText) {
  let s = String(rawText || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  s = s.replace(/^API error \(attempt \d+\):\s*/i, '');
  s = s.replace(/^agent executor error:\s*generating and executing:\s*/i, '');
  s = s.replace(/^request failed:\s*/i, '');
  return s.length > 180 ? `${s.slice(0, 179)}…` : s;
}

function extractErrorStepPayload(step) {
  if (!step || typeof step !== 'object') return null;
  const em = step.errorMessage;
  const errObj = em?.error && typeof em.error === 'object' ? em.error : em;
  const shortErr = String(
    errObj?.shortError ||
      errObj?.message ||
      step.error ||
      ''
  ).trim();
  const userMsg = String(errObj?.userErrorMessage || '').trim();
  const fallbackContent =
    !shortErr && !userMsg && typeof step.content === 'string'
      ? step.content.replace(/^Error:\s*/i, '').trim()
      : '';
  const message = shortErr || userMsg || fallbackContent;
  if (!message) return null;
  const errorCode = Number(errObj?.errorCode || 0) || 0;
  const terminal = Boolean(em?.shouldShowUser);
  return { message, userMsg, errorCode, terminal };
}

function buildStepAnomalyRecord(step, meta, chat, pendingErrorSteps = []) {
  const retryInfosRaw = [
    ...(Array.isArray(chat?.retryInfos) ? chat.retryInfos : []),
    ...(Array.isArray(meta?.retryInfos) ? meta.retryInfos : []),
  ];
  const retryErrorEntries = [];
  for (let i = 0; i < retryInfosRaw.length; i += 1) {
    const ri = retryInfosRaw[i];
    if (!ri || typeof ri !== 'object') continue;
    const errText = String(ri.error || ri.errorMessage || '').trim();
    const reasonCode = Number(ri.reasonCode || 0) || 0;
    const delaySec = duration(ri.retryDelay);
    if (!errText && !(reasonCode > 0 && reasonCode !== 3)) continue;
    const kind = classifyStepAnomalyError(errText, { reasonCode });
    // 纯用户取消且无其他重试时不重复打告警微标（速度列已有「已取消」）
    if (kind === 'canceled') continue;
    retryErrorEntries.push({
      attempt: retryErrorEntries.length + 1,
      kind,
      delaySec: delaySec != null && delaySec > 0 ? +delaySec.toFixed(1) : 0,
      message: cleanAnomalyErrorExcerpt(errText),
      terminal: reasonCode === 3,
      source: 'retry',
    });
  }

  const events = [...retryErrorEntries];
  const declaredRetryCount = Math.max(0, Math.floor(Number(chat?.retryCount || 0)));

  // 合并同一轮前置 ERROR_MESSAGE 步骤（对已被 retryInfos 记录的同源重试做去重，保留断流续跑/安全过滤/离线日志补充）
  const usedRetryKinds = new Map();
  for (const ev of retryErrorEntries) {
    usedRetryKinds.set(ev.kind, (usedRetryKinds.get(ev.kind) || 0) + 1);
  }
  const matchedKindBudget = new Map(usedRetryKinds);

  for (const errStep of pendingErrorSteps || []) {
    const info = extractErrorStepPayload(errStep);
    if (!info) continue;
    const kind = classifyStepAnomalyError(info.message, { errorCode: info.errorCode });
    if (kind === 'canceled') continue;
    const isInterruptOrSafety =
      kind === 'safety' ||
      /The stream was interrupted/i.test(info.message) ||
      info.terminal;
    if (!isInterruptOrSafety) {
      const rem = matchedKindBudget.get(kind) || 0;
      if (rem > 0) {
        matchedKindBudget.set(kind, rem - 1);
        continue;
      }
    }
    events.push({
      attempt: events.length + 1,
      kind,
      delaySec: 0,
      message: cleanAnomalyErrorExcerpt(info.message),
      terminal: Boolean(info.terminal),
      source: 'error_step',
    });
  }

  const isStatusError = step?.status === 'CORTEX_STEP_STATUS_ERROR';
  const isStatusInterrupted = step?.status === 'CORTEX_STEP_STATUS_INTERRUPTED';
  if (events.length === 0 && (isStatusError || isStatusInterrupted)) {
    events.push({
      attempt: 1,
      kind: isStatusInterrupted ? 'disconnect' : 'error',
      delaySec: 0,
      message: '',
      terminal: isStatusError,
      source: 'status',
    });
  }

  const count = Math.max(events.length, declaredRetryCount);
  if (count <= 0) return null;

  if (events.length === 0 && declaredRetryCount > 0) {
    events.push({
      attempt: 1,
      kind: 'error',
      delaySec: 0,
      message: '',
      terminal: false,
      source: 'retry_count',
    });
  }

  const kinds = {};
  let totalDelaySec = 0;
  let hasDanger = isStatusError;
  for (const ev of events) {
    kinds[ev.kind] = (kinds[ev.kind] || 0) + 1;
    if (ev.delaySec > 0) totalDelaySec += ev.delaySec;
    if (ev.terminal || ev.kind === 'rate_limit' || ev.kind === 'auth_or_model') {
      hasDanger = true;
    }
  }
  // 归并主分类：按出现次数降序，同次数按严重度优先级决胜
  let primaryKind = events[0].kind;
  let bestCount = -1;
  let bestPrio = -1;
  for (const [k, c] of Object.entries(kinds)) {
    const prio = ANOMALY_SEVERITY_PRIORITY[k] ?? 1;
    if (c > bestCount || (c === bestCount && prio > bestPrio)) {
      primaryKind = k;
      bestCount = c;
      bestPrio = prio;
    }
  }

  const roundedDelay = totalDelaySec > 0 ? +totalDelaySec.toFixed(1) : 0;
  const severity = hasDanger ? 'danger' : 'warn';
  const compactEvents = events.slice(0, 6).map((ev, idx) => ({
    attempt: idx + 1,
    kind: ev.kind,
    ...(ev.delaySec > 0 ? { delaySec: ev.delaySec } : {}),
    ...(ev.message ? { message: ev.message } : {}),
    ...(ev.terminal ? { terminal: true } : {}),
  }));
  const kindSig = Object.entries(kinds)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
  const sig = `${primaryKind}:${count}:${severity}:${roundedDelay}:${kindSig}`;
  return {
    anomaly: {
      count,
      primaryKind,
      severity,
      totalDelaySec: roundedDelay,
      kinds,
      events: compactEvents,
    },
    anomalySig: sig,
  };
}

/**
 * 从原始轨迹步骤数组与生成器元数据中提取标准化模型步骤指标。
 *
 * 核心处理流程说明：
 * 1. **模型身份 5 级证据链优先级（由高到低）**：
 *    依次检查本请求自身的 5 个字段来源，取首个非空且非占位符（排除 `0`、`unknown`、`MODEL_UNSPECIFIED`、`MODEL_UNKNOWN`）的值：
 *    - 优先级 1：`usage.model`（步骤内 `modelUsage` 或 `retryInfos[0].usage` 记录的模型标识）
 *    - 优先级 2：`chat.usage.model`（关联 `generatorMetadata.chatModel.usage` 记录的模型标识）
 *    - 优先级 3：`chat.model`（`chatModel` 请求级模型标识）
 *    - 优先级 4：`metadata.generatorModel`（步骤 `metadata` 顶层记录的生成模型）
 *    - 优先级 5：`chat.responseModel`（上游返回的具体响应模型名）
 * 2. **测速过滤与排除原因（`timingReason` / `speedReason`）**：
 *    - `'canceled'`：生成已取消，保留用量但不参与测速；
 *    - `'incomplete_or_invalid_timing'`：没有完成生成的证据，或总耗时 `totalDurationSec` 缺失/非正数；
 *    - `'invalid_output_tokens'`：`outputTokens` 不是合法的非负安全整数；
 *    - `'short_timing'`：请求总耗时低于 `MIN_SPEED_DURATION_SECONDS`（0.5s），易受计时器粒度噪声干扰；
 *    - `'inconsistent_timing'`：原生首字延迟 `nativeTtftSec` 大于请求总耗时 `totalDurationSec + 0.01s`（时钟或元数据自相矛盾）；
 *    - `'compaction'` / `'short_sample'`：单步吞吐率可计算，但属于上下文压缩检查点步骤（`CORTEX_STEP_TYPE_CHECKPOINT`）
 *      或输出不足 `MIN_MEAN_OUTPUT_TOKENS`（50 Tokens），因此从平均速度样本（`speedSampleEligible`）中剔除。
 * 3. **末尾步骤上下文回填逻辑**：
 *    若轨迹最后一个模型步骤本身未携带 `contextBreakdown`（例如末尾步骤为轻量更新或缺少内联 `chatModel`），
 *    但整条轨迹的 `generatorMetadata` 中存在最近的 `latestBreakdownChat`，则将该上下文构成与最大预算回填至末尾步骤，
 *    确保面板展示的当前会话上下文水位不丢失。
 *
 * @param {Array<object>} [rawSteps=[]] 原始 Cortex 步骤数组
 * @param {Array<object>} [generatorMetadata=[]] 轨迹级生成器元数据列表
 * @returns {Array<object>} 标准化并完成压缩步骤模型推断的步骤指标列表
 */
const IMAGE_REF_INPUT_TOKENS = 560;

function isGenerateImageStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (step.generateImage && typeof step.generateImage === 'object') return true;
  const t = String(step.type || '').trim().toUpperCase();
  if (t === 'CORTEX_STEP_TYPE_GENERATE_IMAGE' || t === 'GENERATE_IMAGE') return true;
  const toolName = String(step?.metadata?.toolCall?.name || '')
    .trim()
    .replace(/^default_api:/i, '')
    .toLowerCase();
  return toolName === 'generate_image';
}

function estimatePromptTextTokens(text) {
  const s = String(text || '').trim();
  if (!s) return 0;
  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) <= 0x7f) asciiChars += 1;
    else nonAsciiChars += 1;
  }
  return Math.max(1, Math.round(asciiChars * 0.25 + nonAsciiChars * 0.6));
}

function resolveImageGenResolutionTier(gi = {}, args = {}) {
  const w = Number(gi?.width || gi?.imageDimensions?.width) || 0;
  const h = Number(gi?.height || gi?.imageDimensions?.height) || 0;
  const maxDim = Math.max(w, h);
  const pixels = w > 0 && h > 0 ? w * h : 0;
  if (maxDim > 0) {
    if (maxDim <= 640 && (pixels === 0 || pixels <= 360_000)) return '0.5K';
    if (maxDim <= 1536 && (pixels === 0 || pixels <= 1_650_000)) return '1K';
    if (maxDim <= 2816 && (pixels === 0 || pixels <= 6_000_000)) return '2K';
    if (maxDim <= 5632 && (pixels === 0 || pixels <= 24_000_000)) return '4K';
    return '8K';
  }
  const rawSize = String(gi?.imageSize || args?.ImageSize || args?.imageSize || '')
    .trim()
    .toUpperCase();
  if (rawSize === '0.5K' || rawSize === '512' || rawSize === '512PX') return '0.5K';
  if (rawSize === '2K' || rawSize === '2048' || rawSize === '2048PX') return '2K';
  if (rawSize === '4K' || rawSize === '4096' || rawSize === '4096PX') return '4K';
  if (rawSize === '8K' || rawSize === '8192' || rawSize === '8192PX') return '8K';
  return '1K';
}

function resolveImageGenOutputTokens(modelId, resTier) {
  const m = String(modelId || '').toLowerCase();
  if (/nano[-_]?banana[-_]?3\b/.test(m)) {
    if (resTier === '8K') return 11340;
    if (resTier === '4K') return 3780;
    if (resTier === '2K') return 1680;
    return 1120;
  }
  if (/2[._-]5[-_]flash[-_]image/.test(m)) {
    return 1290;
  }
  if (/3(?:[._-]\d+)?[-_]pro[-_]image/.test(m)) {
    return resTier === '4K' || resTier === '8K' ? 2000 : 1120;
  }
  if (resTier === '0.5K') return 747;
  if (resTier === '2K') return 1680;
  if (resTier === '4K' || resTier === '8K') return 2520;
  return 1120;
}

/**
 * 按 Google AI Studio 官方图片生成计费口径估算 `generate_image` 步骤的输入及输出等价 Token。
 *
 * @param {object} step
 * @param {boolean} hasGeneratedResult
 * @returns {{ modelName: string, inputTokens: number, outputTokens: number, aspectRatio: string, resolutionTier: string, imageName: string }}
 */
export function estimateImageGenStepUsage(step, hasGeneratedResult = true) {
  const gi = step?.generateImage && typeof step.generateImage === 'object' ? step.generateImage : {};
  let args = {};
  const rawArgs = step?.metadata?.toolCall?.argumentsJson;
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object') args = parsed;
    } catch {
      // 忽略半流式未闭合参数 JSON
    }
  } else if (rawArgs && typeof rawArgs === 'object') {
    args = rawArgs;
  }
  const modelName =
    String(gi.modelName || gi.model || args?.Model || args?.model || '').trim() ||
    'gemini-3.1-flash-image';
  const prompt = String(gi.prompt || args?.Prompt || args?.prompt || '').trim();
  const refImages = Array.isArray(args?.ImagePaths)
    ? args.ImagePaths.length
    : Array.isArray(args?.imagePaths)
      ? args.imagePaths.length
      : 0;
  const inputTokens = estimatePromptTextTokens(prompt) + refImages * IMAGE_REF_INPUT_TOKENS;
  const resolutionTier = resolveImageGenResolutionTier(gi, args);
  const outputTokens = hasGeneratedResult
    ? resolveImageGenOutputTokens(modelName, resolutionTier)
    : 0;
  const aspectRatio = String(gi.aspectRatio || args?.AspectRatio || args?.aspectRatio || '').trim();
  const imageName = String(gi.imageName || args?.ImageName || args?.imageName || '').trim();
  return {
    modelName,
    inputTokens,
    outputTokens,
    aspectRatio,
    resolutionTier,
    imageName,
  };
}

export function extractModelSteps(rawSteps = [], generatorMetadata = []) {
  const genByStep = new Map();
  const orchestratorExecModels = new Set();
  const orchestratorPlanModels = new Set();
  const collectOrchestratorExecModel = (pc) => {
    const execModel = pc?.planExecuteConfig?.executionModel;
    if (typeof execModel !== 'string' || !execModel.trim()) {
      return;
    }
    const cleanExec = execModel.trim();
    const cleanPlan = String(pc?.planModel || '').trim();
    if (
      /orchestrator|MODEL_PLACEHOLDER_M(?:667|681|537)\b/i.test(
        `${pc?.modelName || ''} ${cleanPlan}`
      ) ||
      (cleanPlan && cleanExec !== cleanPlan)
    ) {
      orchestratorExecModels.add(cleanExec);
      if (cleanPlan) {
        orchestratorPlanModels.add(cleanPlan);
      }
    }
  };
  let latestBreakdownChat = null;
  let latestBreakdownStepIdx = -1;

  for (const gm of generatorMetadata || []) {
    collectOrchestratorExecModel(gm?.plannerConfig);
    if (!gm?.chatModel) {
      continue;
    }
    let gmMaxIdx = -1;
    for (const index of gm?.stepIndices || []) {
      const numIdx = Number(index);
      genByStep.set(numIdx, gm);
      if (Number.isFinite(numIdx) && numIdx > gmMaxIdx) {
        gmMaxIdx = numIdx;
      }
    }
    if (extractContextBreakdown(gm.chatModel)) {
      latestBreakdownChat = gm.chatModel;
      latestBreakdownStepIdx = gmMaxIdx;
    }
  }

  const result = [];
  let lastCompactionStepIdx = -1;
  let turnCounter = 0;
  let activeTurnIndex = null;
  let pendingTurnPrompts = [];
  let pendingTurnHasMedia = false;
  let hasUnconsumedTurn = false;

  const isUserTurnBoundary = (step) => {
    if (!step || typeof step !== 'object') return false;
    const t = String(step.type || '').trim().toUpperCase();
    if (t === 'CORTEX_STEP_TYPE_USER_INPUT' || t === 'USER_INPUT') {
      return true;
    }
    return Boolean(step.userInput && typeof step.userInput === 'object');
  };

  const isValidModelValue = (value) =>
    typeof value === 'string' &&
    value.trim() &&
    !/^(?:0|unknown|MODEL_(?:UNSPECIFIED|UNKNOWN))$/i.test(value.trim());

  const execPhaseRawIndices = new Set();
  const planPhaseRawIndices = new Set();
  const nonOrchTurnRawIndices = new Set();
  const turnMetaByRawIdx = new Map();
  let hasPlanExecHandoff = false;
  {
    const readRawStepModelKey = (step, idx) => {
      const m = step?.metadata;
      const stepIdx = m?.sourceTrajectoryStepInfo?.stepIndex ?? idx;
      const gm = genByStep.get(Number(stepIdx));
      const candidates = [
        m?.modelUsage?.model,
        m?.generatorModel,
        gm?.chatModel?.model,
        gm?.chatModel?.usage?.model,
      ];
      const found = candidates.find(isValidModelValue);
      return found ? found.trim() : '';
    };
    let inPlanExecPhase = false;
    let lastPlanPhaseModel = '';
    let activeTurnHasExplicitConfig = false;
    let activeTurnIsPlanExecute = false;
    let activeTurnPlanModel = '';
    let activeTurnExecModel = '';
    let activeTurnUserPc = null;
    for (let i = 0; i < rawSteps.length; i += 1) {
      const s = rawSteps[i];
      if (isUserTurnBoundary(s)) {
        inPlanExecPhase = false;
        const ui = s?.userInput;
        const userPc = ui?.userConfig?.plannerConfig;
        const defaultAgentSpec = ui?.userAgentSpec?.builtinAgent?.defaultAgent;
        const hasExplicit = Boolean(
          (ui?.userAgentSpec && typeof ui.userAgentSpec === 'object') ||
            (userPc && typeof userPc === 'object')
        );
        const turnExec = String(userPc?.planExecuteConfig?.executionModel || '').trim();
        const turnPlan = String(userPc?.planModel || '').trim();
        const isPlanExec = Boolean(
          defaultAgentSpec?.planExecute ||
            turnExec ||
            /orchestrator|MODEL_PLACEHOLDER_M(?:667|681|537)\b/i.test(
              `${userPc?.modelName || ''} ${turnPlan}`
            )
        );
        activeTurnHasExplicitConfig = hasExplicit;
        activeTurnIsPlanExecute = isPlanExec;
        activeTurnPlanModel = turnPlan;
        activeTurnExecModel = turnExec;
        activeTurnUserPc = userPc && typeof userPc === 'object' ? userPc : null;
        if (isPlanExec) {
          if (turnPlan) orchestratorPlanModels.add(turnPlan);
          if (turnExec && (!turnPlan || turnExec !== turnPlan)) {
            orchestratorExecModels.add(turnExec);
          }
        }
        continue;
      }
      if (activeTurnUserPc || activeTurnPlanModel || activeTurnExecModel) {
        turnMetaByRawIdx.set(i, {
          userPc: activeTurnUserPc,
          planModel: activeTurnPlanModel,
          execModel: activeTurnExecModel,
        });
      }
      const sysMsg = String(s?.systemMessage?.message || s?.systemMessage?.text || '').trim();
      if (/^Plan mode is off\b/i.test(sysMsg)) {
        inPlanExecPhase = true;
        hasPlanExecHandoff = true;
        continue;
      }
      if (/^\[plan review\]/i.test(sysMsg)) {
        inPlanExecPhase = false;
        hasPlanExecHandoff = true;
        continue;
      }
      const toolCalls = Array.isArray(s?.plannerResponse?.toolCalls) ? s.plannerResponse.toolCalls : [];
      const callsExitPlan = toolCalls.some((tc) => String(tc?.name || '').trim() === 'exit_plan_mode');
      const callsEnterPlan = toolCalls.some((tc) => String(tc?.name || '').trim() === 'enter_plan_mode');
      const rawModel = readRawStepModelKey(s, i);
      if (callsExitPlan) {
        planPhaseRawIndices.add(i);
        hasPlanExecHandoff = true;
        if (rawModel) {
          orchestratorPlanModels.add(rawModel);
          lastPlanPhaseModel = rawModel;
        }
        inPlanExecPhase = true;
        continue;
      }
      if (inPlanExecPhase) {
        execPhaseRawIndices.add(i);
        if (
          rawModel &&
          (!lastPlanPhaseModel || rawModel !== lastPlanPhaseModel) &&
          !orchestratorPlanModels.has(rawModel)
        ) {
          orchestratorExecModels.add(rawModel);
        }
        if (callsEnterPlan) {
          inPlanExecPhase = false;
        }
        continue;
      }
      if (activeTurnHasExplicitConfig) {
        if (activeTurnIsPlanExecute) {
          if (
            activeTurnExecModel &&
            rawModel &&
            rawModel === activeTurnExecModel &&
            rawModel !== activeTurnPlanModel
          ) {
            execPhaseRawIndices.add(i);
          } else {
            planPhaseRawIndices.add(i);
          }
        } else {
          nonOrchTurnRawIndices.add(i);
        }
      }
    }
  }

  const hasHumanUserTurn = rawSteps.some(isUserTurnBoundary);

  const isSystemWakeupBoundary = (step) => {
    if (hasHumanUserTurn || !step || typeof step !== 'object') return false;
    if (isCheckpointStep(step)) return false;
    const t = String(step.type || '').trim().toUpperCase();
    if (t !== 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' && t !== 'SYSTEM_MESSAGE') {
      return false;
    }
    const rawMsg = String(step?.systemMessage?.message || step?.content || '').trim();
    const withoutSummary = rawMsg
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
      .trim();
    if (!withoutSummary || /BROWSER_HOST_FACTS/i.test(withoutSummary)) return false;
    return true;
  };

  const extractSystemWakeupInfo = (step) => {
    let raw = String(step?.systemMessage?.message || step?.content || '').trim();
    const sysMatches = [...raw.matchAll(/<SYSTEM_MESSAGE>([\s\S]*?)<\/SYSTEM_MESSAGE>/gi)];
    if (sysMatches.length > 0) {
      raw = sysMatches[sysMatches.length - 1][1].trim();
    } else {
      raw = raw.replace(/^The following is a <SYSTEM_MESSAGE>[\s\S]*?<SYSTEM_MESSAGE>/i, '').replace(/<\/SYSTEM_MESSAGE>\s*$/i, '').trim();
    }
    raw = raw.replace(/^\[Message\]\s+timestamp=\S+\s+sender=\S+\s+priority=\S+\s+content=/i, '').trim();

    const doorbellMatch = raw.match(/^\[swarm\]\s+new board message\s+#(\d+)\s*$/i);
    if (doorbellMatch) {
      const tag = `[swarm] #${doorbellMatch[1]}`;
      return { cleanText: tag, legacyPrompt: tag, hasMedia: false, isDoorbellOnly: true };
    }

    const assignMatch = raw.match(
      /^You have just started\.\s*Your assignment\s*\(recorded on the board as #(\d+)\s+for\s+@?([^\s):]+)\)\s*:\s*([\s\S]*)$/i
    );
    if (assignMatch) {
      const seq = assignMatch[1];
      const member = assignMatch[2];
      const bodyLines = String(assignMatch[3] || '')
        .split(/\r?\n/)
        .map((l) => l.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      const bodyPreview = bodyLines.join(' ');
      const full = bodyPreview ? `#${seq} @${member} · ${bodyPreview}` : `#${seq} @${member}`;
      const cleanText = full.length > 180 ? `${full.slice(0, 179)}…` : full;
      return { cleanText, legacyPrompt: cleanText, hasMedia: false, isDoorbellOnly: false };
    }

    const boardDeltaMatch = raw.match(
      /^\[board\]\s+the latest message is #(\d+)\s*\(you have read up to #(\d+)\)/i
    );
    if (boardDeltaMatch) {
      const tag = `[board] #${boardDeltaMatch[2]} -> #${boardDeltaMatch[1]}`;
      return { cleanText: tag, legacyPrompt: tag, hasMedia: false, isDoorbellOnly: true };
    }

    const monitorTickMatch = raw.match(/^\[monitor\]\s+tick:[^(]*\(iteration\s+(\d+)\)\s*$/i);
    if (monitorTickMatch) {
      const tag = `[monitor] tick #${monitorTickMatch[1]}`;
      return { cleanText: tag, legacyPrompt: tag, hasMedia: false, isDoorbellOnly: false };
    }

    const cleaned = raw
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
    const cleanText = cleaned.length > 180 ? `${cleaned.slice(0, 179)}…` : cleaned;
    return { cleanText, legacyPrompt: cleanText, hasMedia: false, isDoorbellOnly: false };
  };

  const extractUserTurnInfo = (step) => {
    const ui = step?.userInput;
    let raw = '';
    if (typeof ui?.userResponse === 'string' && ui.userResponse.trim()) {
      raw = ui.userResponse;
    } else if (Array.isArray(ui?.items)) {
      raw = ui.items
        .map((it) => (typeof it?.text === 'string' ? it.text : ''))
        .filter(Boolean)
        .join('\n');
    } else if (typeof step?.content === 'string' && step.content.trim()) {
      raw = extractCleanUserRequestBody(step.content);
    }
    const cleaned = String(raw || '')
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
    const mediaArr = Array.isArray(ui?.media)
      ? ui.media
      : Array.isArray(step?.media)
        ? step.media
        : [];
    const hasMedia = mediaArr.length > 0;
    const cleanText = cleaned.length > 180 ? `${cleaned.slice(0, 179)}…` : cleaned;
    const legacyRaw = !cleaned ? (hasMedia ? '[Image/Attachment Prompt]' : '') : hasMedia ? `${cleaned} [Attachment]` : cleaned;
    const legacyPrompt = legacyRaw.length > 180 ? `${legacyRaw.slice(0, 179)}…` : legacyRaw;
    return { cleanText, legacyPrompt, hasMedia };
  };

  let pendingTurnCleanPrompts = [];
  let pendingTurnDoorbellOnly = false;
  let pendingErrorSteps = [];

  const isErrorMessageStep = (step) => {
    if (!step || typeof step !== 'object') return false;
    const t = String(step.type || '').trim().toUpperCase();
    return (
      t === 'CORTEX_STEP_TYPE_ERROR_MESSAGE' ||
      t === 'ERROR_MESSAGE' ||
      Boolean(step.errorMessage && typeof step.errorMessage === 'object')
    );
  };

  const mergeTrailingErrorsIntoStep = (targetStep, errSteps) => {
    if (!targetStep || !Array.isArray(errSteps) || errSteps.length === 0) return;
    const prevEvents = Array.isArray(targetStep.anomaly?.events) ? targetStep.anomaly.events : [];
    const trailingRec = buildStepAnomalyRecord(null, null, null, errSteps);
    if (!trailingRec) return;
    const isStatusOnlyPlaceholder =
      prevEvents.length === 1 &&
      Number(targetStep.anomaly?.count || 0) === 1 &&
      !prevEvents[0].message &&
      !(Number(prevEvents[0].delaySec) > 0) &&
      (prevEvents[0].kind === 'error' || prevEvents[0].kind === 'disconnect');
    if (prevEvents.length === 0 || isStatusOnlyPlaceholder) {
      const nextAnomaly =
        isStatusOnlyPlaceholder &&
        targetStep.anomaly?.severity === 'danger' &&
        trailingRec.anomaly.severity !== 'danger'
          ? { ...trailingRec.anomaly, severity: 'danger' }
          : trailingRec.anomaly;
      targetStep.anomaly = nextAnomaly;
      targetStep.anomalySig =
        nextAnomaly === trailingRec.anomaly
          ? trailingRec.anomalySig
          : trailingRec.anomalySig.replace(':warn:', ':danger:');
      return;
    }
    const mergedKinds = { ...(targetStep.anomaly.kinds || {}) };
    for (const [k, c] of Object.entries(trailingRec.anomaly.kinds || {})) {
      mergedKinds[k] = (mergedKinds[k] || 0) + c;
    }
    const mergedCount = Number(targetStep.anomaly.count || 0) + Number(trailingRec.anomaly.count || 0);
    const mergedDelay = +(
      Number(targetStep.anomaly.totalDelaySec || 0) + Number(trailingRec.anomaly.totalDelaySec || 0)
    ).toFixed(1);
    const mergedSeverity =
      targetStep.anomaly.severity === 'danger' || trailingRec.anomaly.severity === 'danger'
        ? 'danger'
        : 'warn';
    let primaryKind = targetStep.anomaly.primaryKind || trailingRec.anomaly.primaryKind;
    let bestCount = -1;
    let bestPrio = -1;
    for (const [k, c] of Object.entries(mergedKinds)) {
      const prio = ANOMALY_SEVERITY_PRIORITY[k] ?? 1;
      if (c > bestCount || (c === bestCount && prio > bestPrio)) {
        primaryKind = k;
        bestCount = c;
        bestPrio = prio;
      }
    }
    const combinedEvents = [...prevEvents, ...(trailingRec.anomaly.events || [])]
      .slice(0, 6)
      .map((ev, i) => ({ ...ev, attempt: i + 1 }));
    const kindSig = Object.entries(mergedKinds)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, v]) => `${k}=${v}`)
      .join(',');
    targetStep.anomaly = {
      count: mergedCount,
      primaryKind,
      severity: mergedSeverity,
      totalDelaySec: mergedDelay,
      kinds: mergedKinds,
      events: combinedEvents,
    };
    targetStep.anomalySig = `${primaryKind}:${mergedCount}:${mergedSeverity}:${mergedDelay}:${kindSig}`;
  };

  rawSteps.forEach((s, index) => {
    const isHumanBoundary = isUserTurnBoundary(s);
    const isWakeupBoundary = !isHumanBoundary && isSystemWakeupBoundary(s);
    if (isHumanBoundary || isWakeupBoundary) {
      if (pendingErrorSteps.length > 0 && result.length > 0) {
        const lastPrev = result[result.length - 1];
        if (lastPrev.turnIndex === activeTurnIndex) {
          mergeTrailingErrorsIntoStep(lastPrev, pendingErrorSteps);
        }
      }
      pendingErrorSteps = [];
      const { cleanText, legacyPrompt, hasMedia, isDoorbellOnly = false } = isHumanBoundary
        ? extractUserTurnInfo(s)
        : extractSystemWakeupInfo(s);
      if (!hasUnconsumedTurn) {
        hasUnconsumedTurn = true;
        pendingTurnPrompts = legacyPrompt ? [legacyPrompt] : [];
        pendingTurnCleanPrompts = cleanText ? [cleanText] : [];
        pendingTurnHasMedia = hasMedia;
        pendingTurnDoorbellOnly = Boolean(isWakeupBoundary && isDoorbellOnly);
      } else if (isWakeupBoundary && pendingTurnDoorbellOnly && !isDoorbellOnly && cleanText) {
        // 合并连续唤醒步时，用紧随其后的真实简报/任务正文覆盖前置的纯 #seq 门铃提示
        pendingTurnPrompts = legacyPrompt ? [legacyPrompt] : [];
        pendingTurnCleanPrompts = [cleanText];
        pendingTurnDoorbellOnly = false;
      } else if (!(isWakeupBoundary && isDoorbellOnly && !pendingTurnDoorbellOnly)) {
        if (
          legacyPrompt &&
          pendingTurnPrompts[pendingTurnPrompts.length - 1] !== legacyPrompt
        ) {
          pendingTurnPrompts.push(legacyPrompt);
        }
        if (
          cleanText &&
          pendingTurnCleanPrompts[pendingTurnCleanPrompts.length - 1] !== cleanText
        ) {
          pendingTurnCleanPrompts.push(cleanText);
        }
        if (hasMedia) pendingTurnHasMedia = true;
      }
    }

    if (isErrorMessageStep(s)) {
      pendingErrorSteps.push(s);
      return;
    }

    const m = s?.metadata || {};
    const u = m?.modelUsage || m?.retryInfos?.[0]?.usage;
    const isImageGen = !u && isGenerateImageStep(s);
    if (!u && !isImageGen) {
      return;
    }
    const stepPendingErrors = pendingErrorSteps;
    pendingErrorSteps = [];

    let stepIsTurnStart = false;
    let stepTurnPrompt = '';
    let stepTurnPromptClean = '';
    let stepTurnHasMedia = false;
    let stepTurnMediaOnly = false;
    if (hasUnconsumedTurn) {
      turnCounter += 1;
      activeTurnIndex = turnCounter;
      stepIsTurnStart = true;
      const joinedPrompt = pendingTurnPrompts.join('\n').trim();
      const joinedClean = pendingTurnCleanPrompts.join('\n').trim();
      stepTurnPrompt =
        joinedPrompt.length > 180 ? `${joinedPrompt.slice(0, 179)}…` : joinedPrompt;
      stepTurnPromptClean =
        joinedClean.length > 180 ? `${joinedClean.slice(0, 179)}…` : joinedClean;
      stepTurnHasMedia = pendingTurnHasMedia;
      stepTurnMediaOnly = Boolean(pendingTurnHasMedia && !stepTurnPromptClean);
      hasUnconsumedTurn = false;
      pendingTurnPrompts = [];
      pendingTurnCleanPrompts = [];
      pendingTurnHasMedia = false;
      pendingTurnDoorbellOnly = false;
    }

    const stepIndex = m.sourceTrajectoryStepInfo?.stepIndex ?? index;
    if (isImageGen) {
      const isClearedImg = s.status === 'CORTEX_STEP_STATUS_CLEARED';
      const explicitlyIncompleteImg = Boolean(
        s.status && s.status !== 'CORTEX_STEP_STATUS_DONE' && !isClearedImg
      );
      const startIsoImg = m.startedAt || m.createdAt || null;
      const startMsImg = parseIsoMs(m.createdAt || m.startedAt);
      const measuredImgDuration = requestDuration(
        startIsoImg,
        isClearedImg ? null : m.completedAt
      );
      const completeImg = !explicitlyIncompleteImg && measuredImgDuration !== null;
      const hasGeneratedMedia = Boolean(
        s?.generateImage?.generatedMedia?.uri ||
          (completeImg &&
            s.status !== 'CORTEX_STEP_STATUS_ERROR' &&
            s.status !== 'CORTEX_STEP_STATUS_CANCELED')
      );
      const imgUsage = estimateImageGenStepUsage(s, hasGeneratedMedia);
      const totalDurationSecImg = completeImg ? measuredImgDuration : null;

      let imgTimingReason = null;
      if (s.status === 'CORTEX_STEP_STATUS_CANCELED') {
        imgTimingReason = 'canceled';
      } else if (s.status === 'CORTEX_STEP_STATUS_ERROR') {
        imgTimingReason = 'error';
      } else if (s.status === 'CORTEX_STEP_STATUS_INTERRUPTED') {
        imgTimingReason = 'interrupted';
      } else if (!completeImg || !(totalDurationSecImg > 0)) {
        imgTimingReason = 'incomplete_or_invalid_timing';
      } else if (!(imgUsage.outputTokens > 0)) {
        imgTimingReason = 'invalid_output_tokens';
      } else if (totalDurationSecImg < MIN_SPEED_DURATION_SECONDS) {
        imgTimingReason = 'short_timing';
      }

      const imgTokPerSec =
        imgTimingReason === null ? imgUsage.outputTokens / totalDurationSecImg : null;
      const anomalyRecImg = buildStepAnomalyRecord(s, m, null, stepPendingErrors);

      result.push({
        stepIndex,
        isCompactionStep: false,
        isImageGenStep: true,
        modelKey: imgUsage.modelName,
        modelSource: 'generateImage.modelName',
        responseModel: imgUsage.modelName,
        modelIdentityVersion: MODEL_IDENTITY_VERSION,
        modelDisplayName: '',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        createdAt: m.createdAt || m.startedAt || null,
        createdAtMs: Math.floor(startMsImg),
        hasVisibleText: false,
        hasToolCalls: false,
        inputTokens: imgUsage.inputTokens,
        cacheReadTokens: 0,
        outputTokens: imgUsage.outputTokens,
        thinkingTokens: 0,
        responseTokens: imgUsage.outputTokens,
        estimatedContextTokens: 0,
        maxContextBudgetTokens: 0,
        contextBreakdown: null,
        measurementVersion: MEASUREMENT_VERSION,
        isComplete: completeImg,
        nativeTtftSec: null,
        nativeStreamSec: null,
        viewableDelaySec: elapsed(startMsImg, parseIsoMs(m.viewableAt)),
        ttftSec: null,
        ttftSource: 'unavailable',
        thinkingDurationSec: null,
        totalDurationSec: totalDurationSecImg,
        totalTokPerSec: imgTokPerSec,
        speedBasis: imgTokPerSec === null ? 'unavailable' : 'request_total',
        speedSampleEligible: false,
        speedReason: imgTimingReason || 'image_gen',
        ...(anomalyRecImg
          ? { anomaly: anomalyRecImg.anomaly, anomalySig: anomalyRecImg.anomalySig }
          : {}),
        turnIndex: activeTurnIndex,
        isTurnStart: stepIsTurnStart,
        ...(stepIsTurnStart && stepTurnPrompt ? { turnPrompt: stepTurnPrompt } : {}),
        ...(stepIsTurnStart && stepTurnPromptClean ? { turnPromptClean: stepTurnPromptClean } : {}),
        ...(stepIsTurnStart ? { turnHasMedia: stepTurnHasMedia, turnMediaOnly: stepTurnMediaOnly } : {}),
      });
      return;
    }
    if (Array.isArray(m.generatorMetadata)) {
      for (const g of m.generatorMetadata) {
        collectOrchestratorExecModel(g?.plannerConfig);
      }
    }
    const inlineChat = Array.isArray(m.generatorMetadata)
      ? m.generatorMetadata.find((g) => g?.chatModel)
      : null;
    const gm = inlineChat || genByStep.get(Number(stepIndex));
    const chat = gm?.chatModel;
    const p = s.plannerResponse || {};
    const isCompactionStep = isCheckpointStep(s);
    if (isCompactionStep && Number.isFinite(Number(stepIndex))) {
      lastCompactionStepIdx = Math.max(lastCompactionStepIdx, Number(stepIndex));
    }

    const inputTokens = safeTokenCount(u.inputTokens);
    const cacheReadTokens = safeTokenCount(u.cacheReadTokens);
    const outputTokens = safeTokenCount(u.outputTokens);
    const rawThinkingTok = safeTokenCount(
      p.thinkingTokens ??
        u.thinkingOutputTokens ??
        chat?.usage?.thinkingOutputTokens ??
        0
    );
    const rawResponseTok =
      p.responseTokens ??
      u.responseOutputTokens ??
      chat?.usage?.responseOutputTokens;
    const thinkingTokens =
      rawResponseTok !== undefined && rawResponseTok !== null
        ? rawThinkingTok
        : Math.min(outputTokens, rawThinkingTok);
    const responseTokens =
      rawResponseTok !== undefined && rawResponseTok !== null
        ? safeTokenCount(rawResponseTok)
        : Math.max(0, outputTokens - thinkingTokens);

    const start = parseIsoMs(m.createdAt);
    // 轨迹清理可把已生成的步骤改为 CLEARED；仍需原始生成结束时间，避免将清理时间计入测速。
    const isCleared = s.status === 'CORTEX_STEP_STATUS_CLEARED';
    const measuredDuration = requestDuration(
      m.createdAt,
      m.finishedGeneratingAt || (isCleared ? null : m.completedAt)
    );
    const explicitlyIncomplete = Boolean(
      s.status && s.status !== 'CORTEX_STEP_STATUS_DONE' && !isCleared
    );
    const complete = !explicitlyIncomplete && measuredDuration !== null;
    const totalDurationSec = complete ? measuredDuration : null;
    const nativeTtftSec = duration(chat?.timeToFirstToken);

    // 阶段计时器（streamingDuration / thinkingDuration）仅作诊断展示：
    // 缓冲式工具调用会导致 streamingDuration 极小，因此绝不能将其作为速度分母或从总耗时中扣除
    const nativeStreamSec = duration(chat?.streamingDuration);
    const thinkingDurationSec = duration(p.thinkingDuration);

    // 先校验状态、耗时与 Token 合法性，再判定压缩步与短样本。
    let timingReason = null;
    if (s.status === 'CORTEX_STEP_STATUS_CANCELED') {
      timingReason = 'canceled';
    } else if (s.status === 'CORTEX_STEP_STATUS_ERROR') {
      timingReason = 'error';
    } else if (s.status === 'CORTEX_STEP_STATUS_INTERRUPTED') {
      timingReason = 'interrupted';
    } else if (!complete || !(totalDurationSec > 0)) {
      timingReason = 'incomplete_or_invalid_timing';
    } else if (!validCount(u.outputTokens)) {
      timingReason = 'invalid_output_tokens';
    } else if (totalDurationSec < MIN_SPEED_DURATION_SECONDS) {
      timingReason = 'short_timing';
    } else if (
      nativeTtftSec !== null &&
      nativeTtftSec > totalDurationSec + 0.01
    ) {
      timingReason = 'inconsistent_timing';
    }

    const totalTokPerSec =
      timingReason === null ? outputTokens / totalDurationSec : null;
    const shortOutputSample =
      totalTokPerSec !== null && outputTokens < MIN_MEAN_OUTPUT_TOKENS;
    const speedReason =
      timingReason ||
      (isCompactionStep
        ? 'compaction'
        : shortOutputSample
          ? 'short_sample'
          : null);

    const context = chat?.chatStartMetadata?.contextWindowMetadata;
    const contextBreakdown = extractContextBreakdown(chat);

    // 模型身份 5 级证据链优先级：仅采信当前请求自身的显式字段；
    // 若 Checkpoint 压缩步骤缺失模型字段，稍后由 inferCompactionStepModels 从同轨迹邻居步骤回退推断
    const modelCandidates = [
      ['usage.model', u.model],
      ['chat.usage.model', chat?.usage?.model],
      ['chat.model', chat?.model],
      ['metadata.generatorModel', m.generatorModel],
      ['chat.responseModel', chat?.responseModel],
    ];
    const identity = modelCandidates.find(([, value]) =>
      isValidModelValue(value)
    );
    const rawResponseModel = [
      chat?.responseModel,
      u?.responseModel,
      m?.responseModel,
    ].find(isValidModelValue);

    const resolvedModelKey = identity ? identity[1].trim() : 'unknown';
    const rawDisplayName = String(chat?.modelDisplayName || '').trim();
    const isExplicitNamedWorker = /\bOrchestrator\s+Worker\s*\([^)]+\)/i.test(rawDisplayName);
    const isLeakedPlannerOrchDisplay =
      Boolean(rawDisplayName) &&
      /\borchestrator\b/i.test(rawDisplayName) &&
      !isExplicitNamedWorker;
    const isGenericWorkerDisplay =
      !rawDisplayName ||
      isLeakedPlannerOrchDisplay ||
      /^gemini\s+(?:flash|pro)(?:\s+worker)?$/i.test(rawDisplayName);
    const isHydrogenWorkerStep =
      resolvedModelKey === 'MODEL_PLACEHOLDER_M669' ||
      /^gemini-flash-worker-agy$/i.test(rawResponseModel || '');
    const isNeonWorkerStep = /^gemini-(?:4-)?neon-worker-agy$/i.test(rawResponseModel || '');
    const isNonOrchTurnStep = nonOrchTurnRawIndices.has(index);
    const isExecWorkerStep = !isNonOrchTurnStep && orchestratorExecModels.has(resolvedModelKey);

    let resolvedDisplayName = rawDisplayName;
    if (isHydrogenWorkerStep && isGenericWorkerDisplay) {
      resolvedDisplayName = 'Orchestrator Worker (Hydrogen)';
    } else if (isNeonWorkerStep && isGenericWorkerDisplay) {
      resolvedDisplayName = 'Orchestrator Worker (Neon)';
    } else if (isExecWorkerStep && isLeakedPlannerOrchDisplay) {
      // 非 Hydrogen 执行模型（如 Neon / Claude Worker）若继承了主编排器展示名，清空以交由自身模型身份解析
      resolvedDisplayName = '';
    }

    const isImplementorStep =
      execPhaseRawIndices.has(index) ||
      isExecWorkerStep ||
      resolvedModelKey === 'MODEL_PLACEHOLDER_M669' ||
      /worker-agy/i.test(rawResponseModel || '') ||
      /orchestrator\s+worker/i.test(resolvedDisplayName || rawDisplayName || '');
    const isOrchestratorPlannerStep =
      !isImplementorStep &&
      (planPhaseRawIndices.has(index) ||
        /\bMODEL_PLACEHOLDER_M(?:667|681|537)\b/i.test(resolvedModelKey) ||
        /gemini-pro-orchestrator/i.test(`${resolvedModelKey} ${rawResponseModel || ''}`) ||
        /^orchestrator\s*\(/i.test(resolvedDisplayName || rawDisplayName || '') ||
        (!isNonOrchTurnStep &&
          (orchestratorExecModels.size > 0 || hasPlanExecHandoff) &&
          orchestratorPlanModels.has(resolvedModelKey)));
    const orchestratorRole = isImplementorStep
      ? 'implementor'
      : isOrchestratorPlannerStep
        ? 'orchestrator'
        : null;

    const turnMeta = turnMetaByRawIdx.get(index) || null;
    const gmPc = gm?.plannerConfig || (Array.isArray(m.generatorMetadata) ? m.generatorMetadata.find((g) => g?.plannerConfig)?.plannerConfig : null) || null;
    const stepStatus =
      s.status === 'CORTEX_STEP_STATUS_CANCELED'
        ? 'canceled'
        : s.status === 'CORTEX_STEP_STATUS_ERROR'
          ? 'error'
          : s.status === 'CORTEX_STEP_STATUS_INTERRUPTED'
            ? 'interrupted'
            : 'done';

    const rawToolCalls = Array.isArray(p.toolCalls) ? p.toolCalls : [];
    let toolProfile = null;
    if (rawToolCalls.length > 0) {
      let edit = 0;
      let read = 0;
      let exec = 0;
      let delegate = 0;
      let mcp = 0;
      for (let ti = 0; ti < rawToolCalls.length; ti += 1) {
        const cat = classifyToolCategory(rawToolCalls[ti]);
        if (cat === 'edit') edit += 1;
        else if (cat === 'read') read += 1;
        else if (cat === 'exec') exec += 1;
        else if (cat === 'delegate') delegate += 1;
        else if (cat === 'mcp') mcp += 1;
      }
      let failed = 0;
      for (let nxt = index + 1; nxt < rawSteps.length; nxt += 1) {
        const ns = rawSteps[nxt];
        if (!ns || typeof ns !== 'object') continue;
        if (isUserTurnBoundary(ns)) break;
        const nm = ns.metadata;
        if (nm?.modelUsage || nm?.retryInfos?.[0]?.usage) break;
        if (isFailedToolResultRawStep(ns)) {
          failed += 1;
        }
      }
      toolProfile = {
        total: rawToolCalls.length,
        edit,
        read,
        exec,
        delegate,
        mcp,
        failed: Math.min(rawToolCalls.length, failed),
      };
    }

    const configThinking =
      extractThinkingLevelFromPlannerConfig(gmPc) ||
      extractThinkingLevelFromPlannerConfig(turnMeta?.userPc) ||
      extractThinkingLevelFromPlannerConfig(chat?.plannerConfig) ||
      extractThinkingLevelFromPlannerConfig(m?.plannerConfig);
    const labelThinking = !configThinking
      ? extractThinkingLevelFromLabel(
          rawDisplayName,
          resolvedDisplayName,
          resolvedModelKey,
          rawResponseModel,
          chat?.model,
          gmPc?.modelName,
          turnMeta?.userPc?.modelName
        )
      : '';
    const thinkingLevel =
      configThinking ||
      labelThinking ||
      inferThinkingLevelFromTokens(thinkingTokens, responseTokens);
    const thinkingLevelSource = configThinking
      ? 'config'
      : labelThinking
        ? 'label'
        : 'inferred';

    const metaPlanModel = String(
      gmPc?.planModel || turnMeta?.planModel || [...orchestratorPlanModels][0] || ''
    ).trim();
    const metaExecModel = String(
      gmPc?.planExecuteConfig?.executionModel ||
        turnMeta?.execModel ||
        [...orchestratorExecModels][0] ||
        ''
    ).trim();
    const orchestratorMeta =
      orchestratorRole || (metaPlanModel && metaExecModel && metaPlanModel !== metaExecModel)
        ? {
            role: orchestratorRole || 'orchestrator',
            ...(metaPlanModel ? { planModel: metaPlanModel } : {}),
            ...(metaExecModel ? { execModel: metaExecModel } : {}),
          }
        : null;

    const anomalyRec = buildStepAnomalyRecord(s, m, chat, stepPendingErrors);

    const rawSelectedModelCandidate = routeCleanStr(
      chat?.selectedModel ||
        rawDisplayName ||
        gmPc?.modelName ||
        turnMeta?.userPc?.modelName ||
        ''
    );
    const selectedModel =
      rawSelectedModelCandidate && !/^MODEL_(?:PLACEHOLDER|UNSPECIFIED|UNKNOWN)/i.test(rawSelectedModelCandidate)
        ? rawSelectedModelCandidate
        : routeIdentifyModel(rawSelectedModelCandidate)?.key
          ? routeIdentifyModel(rawSelectedModelCandidate).display
          : '';
    const routedModel = routeCleanStr(
      chat?.responseModelFull ||
        rawResponseModel ||
        chat?.customMetadata?.model_enum ||
        chat?.modelEnum ||
        ''
    );
    const routeMismatch =
      !orchestratorRole &&
      !isCompactionStep &&
      detectRouteMismatch({
        selectedModel,
        routedModel,
        modelEnum: chat?.customMetadata?.model_enum || chat?.modelEnum || null,
        knownModelEnums: null,
        customMetadata: chat?.customMetadata || null,
        apiProvider: u.apiProvider || chat?.usage?.apiProvider || null,
      });

    result.push({
      stepIndex,
      isCompactionStep,
      orchestratorRole,
      ...(orchestratorMeta ? { orchestratorMeta } : {}),
      ...(selectedModel ? { selectedModel } : {}),
      ...(routedModel ? { routedModel } : {}),
      ...(routeMismatch ? { routeMismatch: true } : {}),
      stepStatus,
      ...(toolProfile ? { toolProfile } : {}),
      thinkingLevel,
      thinkingLevelSource,
      efficiencyTelemetryVersion: EFFICIENCY_TELEMETRY_VERSION,
      modelKey: resolvedModelKey,
      modelSource: identity?.[0] || 'unavailable',
      responseModel: rawResponseModel ? rawResponseModel.trim() : '',
      modelIdentityVersion: MODEL_IDENTITY_VERSION,
      modelDisplayName: resolvedDisplayName,
      apiProvider: u.apiProvider || chat?.usage?.apiProvider || '',
      createdAt: m.createdAt || null,
      createdAtMs: Math.floor(start),
      hasVisibleText:
        String(p.modifiedResponse || p.response || '').trim().length > 0,
      hasToolCalls: rawToolCalls.length > 0,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      responseTokens,
      estimatedContextTokens: Number(
        context?.estimatedTokensUsed || contextBreakdown?.totalTokens || 0
      ),
      maxContextBudgetTokens: Number(context?.maxContextTokens || 256000),
      ...(context?.maxContextTokens > 0 ? { reportedContextLimitTokens: Number(context.maxContextTokens) } : {}),
      contextBreakdown,
      measurementVersion: MEASUREMENT_VERSION,
      isComplete: complete,
      nativeTtftSec,
      nativeStreamSec,
      viewableDelaySec: elapsed(start, parseIsoMs(m.viewableAt)),
      ttftSec: nativeTtftSec,
      ttftSource: nativeTtftSec === null ? 'unavailable' : 'native',
      thinkingDurationSec,
      totalDurationSec,
      totalTokPerSec,
      speedBasis: totalTokPerSec === null ? 'unavailable' : 'request_total',
      speedSampleEligible:
        totalTokPerSec !== null && !shortOutputSample && !isCompactionStep,
      speedReason,
      ...(anomalyRec ? { anomaly: anomalyRec.anomaly, anomalySig: anomalyRec.anomalySig } : {}),
      turnIndex: activeTurnIndex,
      isTurnStart: stepIsTurnStart,
      ...(stepIsTurnStart && stepTurnPrompt ? { turnPrompt: stepTurnPrompt } : {}),
      ...(stepIsTurnStart && stepTurnPromptClean ? { turnPromptClean: stepTurnPromptClean } : {}),
      ...(stepIsTurnStart ? { turnHasMedia: stepTurnHasMedia, turnMediaOnly: stepTurnMediaOnly } : {}),
    });
  });

  if (pendingErrorSteps.length > 0 && result.length > 0) {
    const lastStep = result[result.length - 1];
    if (lastStep.turnIndex === activeTurnIndex) {
      mergeTrailingErrorsIntoStep(lastStep, pendingErrorSteps);
    }
  }

  // 末尾步骤上下文回填：若最后一个非压缩步骤缺少 contextBreakdown，且最近一次有效的 generatorMetadata 未跨过压缩边界，则补齐
  if (
    result.length > 0 &&
    !result[result.length - 1].isCompactionStep &&
    !result[result.length - 1].contextBreakdown &&
    latestBreakdownChat &&
    (lastCompactionStepIdx < 0 || latestBreakdownStepIdx > lastCompactionStepIdx)
  ) {
    const lastStep = result[result.length - 1];
    const fallbackBreakdown = extractContextBreakdown(latestBreakdownChat);
    const fallbackCtx =
      latestBreakdownChat?.chatStartMetadata?.contextWindowMetadata;
    lastStep.contextBreakdown = fallbackBreakdown;
    if (!lastStep.estimatedContextTokens) {
      lastStep.estimatedContextTokens = Number(
        fallbackCtx?.estimatedTokensUsed || fallbackBreakdown?.totalTokens || 0
      );
    }
    if (fallbackCtx?.maxContextTokens) {
      lastStep.maxContextBudgetTokens = Number(fallbackCtx.maxContextTokens);
    }
  }

  return annotateCacheBreaks(inferCompactionStepModels(result));
}

/**
 * 为缺失显式模型标识的上下文压缩步骤（`isCompactionStep`）推断归属模型。
 *
 * 4 轮前后向邻居回退推断规则（仅选取拥有真实显式模型身份 `isExplicitDonor` 的步骤作为捐赠者）：
 * - **第 1 轮（前向同 Provider 优先）**：从当前位置向前（`idx - 1 -> 0`）查找首个 `apiProvider` 兼容的显式模型步骤；
 * - **第 2 轮（后向同 Provider 次之）**：若前向未找到，从当前位置向后（`idx + 1 -> steps.length - 1`）查找首个 `apiProvider` 兼容的显式模型步骤；
 * - **第 3 轮（前向任意显式模型回退）**：若仍未找到，忽略 Provider 限制，向前查找最近的任意显式模型步骤；
 * - **第 4 轮（后向任意显式模型兜底）**：最后向后查找最近的任意显式模型步骤。
 *
 * 命中后将 `modelKey` 补齐并将 `modelSource` 标记为 `'inferred_compaction'`，同时补齐同模型的 `responseModel` 与 `modelDisplayName`。
 *
 * @param {Array<object>} steps 已提取的步骤列表
 * @returns {Array<object>} 补齐压缩步骤模型归属后的步骤列表
 */
export function inferCompactionStepModels(steps) {
  if (!Array.isArray(steps) || steps.length < 2) {
    return steps;
  }

  const isExplicitDonor = (step) =>
    Boolean(
      step &&
        !step.isImageGenStep &&
        step.modelKey &&
        step.modelKey !== 'unknown' &&
        step.modelSource !== 'inferred_compaction' &&
        step.modelSource !== 'legacy_unverified'
    );

  const isProviderCompatible = (target, donor) =>
    !target.apiProvider ||
    !donor.apiProvider ||
    target.apiProvider === donor.apiProvider;

  return steps.map((step, idx) => {
    if (!step?.isCompactionStep) {
      return step;
    }
    const needsModel = !step.modelKey || step.modelKey === 'unknown';
    const needsUpstream =
      step.modelSource === 'inferred_compaction' && !step.responseModel;
    if (!needsModel && !needsUpstream) {
      return step;
    }

    const canDonate = (cand) => {
      if (!isExplicitDonor(cand)) return false;
      if (!needsModel) {
        return cand.modelKey === step.modelKey && Boolean(cand.responseModel);
      }
      return true;
    };

    let donor = null;

    // 第 1 轮：前向查找同 API Provider 的最近显式模型步骤
    for (let j = idx - 1; j >= 0; j--) {
      if (canDonate(steps[j]) && isProviderCompatible(step, steps[j])) {
        donor = steps[j];
        break;
      }
    }
    // 第 2 轮：后向查找同 API Provider 的最近显式模型步骤
    if (!donor) {
      for (let j = idx + 1; j < steps.length; j++) {
        if (canDonate(steps[j]) && isProviderCompatible(step, steps[j])) {
          donor = steps[j];
          break;
        }
      }
    }
    // 第 3 轮：前向查找任意最近显式模型步骤
    if (!donor) {
      for (let j = idx - 1; j >= 0; j--) {
        if (canDonate(steps[j])) {
          donor = steps[j];
          break;
        }
      }
    }
    // 第 4 轮：后向查找任意最近显式模型步骤
    if (!donor) {
      for (let j = idx + 1; j < steps.length; j++) {
        if (canDonate(steps[j])) {
          donor = steps[j];
          break;
        }
      }
    }

    if (!donor) {
      return step;
    }

    const nextModelKey = needsModel ? donor.modelKey : step.modelKey;
    const nextModelSource = needsModel ? 'inferred_compaction' : step.modelSource;
    const donorSameModel = donor.modelKey === nextModelKey;
    const nextResponseModel =
      step.responseModel || (donorSameModel ? donor.responseModel || '' : '');
    const nextDisplayName =
      step.modelDisplayName || (donorSameModel ? donor.modelDisplayName || '' : '');
    const nextMaxBudget =
      !step.reportedContextLimitTokens && donor.maxContextBudgetTokens > 0
        ? donor.maxContextBudgetTokens
        : step.maxContextBudgetTokens;

    if (
      nextModelKey === step.modelKey &&
      nextModelSource === step.modelSource &&
      nextResponseModel === (step.responseModel || '') &&
      nextDisplayName === (step.modelDisplayName || '') &&
      nextMaxBudget === step.maxContextBudgetTokens
    ) {
      return step;
    }

    return {
      ...step,
      modelKey: nextModelKey,
      modelSource: nextModelSource,
      responseModel: nextResponseModel,
      modelDisplayName: nextDisplayName,
      maxContextBudgetTokens: nextMaxBudget,
    };
  });
}

/**
 * 规范化并迁移从磁盘缓存加载的历史步骤对象。
 *
 * 迁移与歧义清理规则：
 * 1. **旧版 `v9` 缓存 `MODEL_PLACEHOLDER_M418` 歧义清理**：
 *    旧版 `v9` 缓存既把真实的 Argon 模型请求记为 `MODEL_PLACEHOLDER_M418`，又把缺失模型元数据的默认回退值硬编码为 `MODEL_PLACEHOLDER_M418`。
 *    在缺乏原始轨迹证据时两者无法区分，因此迁移时保留 Token 用量与时间信息，将 `MODEL_PLACEHOLDER_M418`（及空模型名）
 *    统一重置为 `modelKey: 'unknown'`、`modelSource: 'legacy_unverified'`，并把原值保存在 `legacyModelKey` 中，交由后续全量重载从原始轨迹恢复真实身份。
 * 2. **跨测量版本速度字段失效保护**：
 *    若缓存步骤的 `measurementVersion` 与当前 `MEASUREMENT_VERSION` 不一致，保留计费 Token 数据以防重载失败丢失账单，
 *    但将所有派生速度与阶段耗时字段清空并标记 `speedReason: 'legacy_cache'`，防止旧口径算出的失真速率混入当前统计。
 *
 * @param {object} step 缓存中的步骤对象
 * @returns {object} 迁移并清洗后的步骤对象
 */
export function normalizeCachedStep(step) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) {
    return null;
  }
  if (step.modelIdentityVersion !== MODEL_IDENTITY_VERSION) {
    const ambiguous =
      !step.modelKey || step.modelKey === 'MODEL_PLACEHOLDER_M418';
    step = {
      ...step,
      modelIdentityVersion: MODEL_IDENTITY_VERSION,
      ...(ambiguous
        ? {
            legacyModelKey: step.modelKey || null,
            modelKey: 'unknown',
            modelDisplayName: '',
            modelSource: 'legacy_unverified',
          }
        : { modelSource: 'legacy_explicit' }),
    };
  }

  const DEAD_V3_KEYS = [
    'phaseDurationSec',
    'phaseTokPerSec',
    'phaseReason',
    'answerStartDelaySec',
    'streamDurationSec',
    'streamTokens',
    'streamTokPerSec',
  ];
  const hasDeadV3Key = DEAD_V3_KEYS.some((k) => Object.prototype.hasOwnProperty.call(step, k));
  if (hasDeadV3Key) {
    step = { ...step };
    for (const k of DEAD_V3_KEYS) {
      delete step[k];
    }
  }

  const safeIn = safeTokenCount(step.inputTokens);
  const safeCache = safeTokenCount(step.cacheReadTokens);
  const safeOut = safeTokenCount(step.outputTokens);
  const safeThink = safeTokenCount(step.thinkingTokens);
  const safeResp =
    step.responseTokens !== undefined && step.responseTokens !== null
      ? safeTokenCount(step.responseTokens)
      : Math.max(0, safeOut - safeThink);

  if (
    step.inputTokens !== safeIn ||
    step.cacheReadTokens !== safeCache ||
    step.outputTokens !== safeOut ||
    step.thinkingTokens !== safeThink ||
    step.responseTokens !== safeResp
  ) {
    step = {
      ...step,
      inputTokens: safeIn,
      cacheReadTokens: safeCache,
      outputTokens: safeOut,
      thinkingTokens: safeThink,
      responseTokens: safeResp,
    };
  }

  if (
    step.routeMismatch &&
    step.selectedModel &&
    step.routedModel &&
    routeModelFamilyOf(step.routedModel) &&
    !detectRouteMismatch({
      selectedModel: step.selectedModel,
      routedModel: step.routedModel,
      apiProvider: step.apiProvider || null,
    })
  ) {
    step = { ...step };
    delete step.routeMismatch;
  }

  if (step.measurementVersion === MEASUREMENT_VERSION) {
    return step;
  }

  return {
    ...step,
    measurementVersion: null,
    isComplete: false,
    nativeTtftSec: null,
    nativeStreamSec: null,
    viewableDelaySec: null,
    ttftSec: null,
    ttftSource: 'unavailable',
    thinkingDurationSec: null,
    totalDurationSec: null,
    totalTokPerSec: null,
    speedBasis: 'unavailable',
    speedSampleEligible: false,
    speedReason: 'legacy_cache',
  };
}

/**
 * 提取单个步骤的速度度量摘要及其是否具备纳入平均速度统计的资格。
 *
 * @param {object} step 标准化步骤对象
 * @returns {{ value: number | null, tokens: number, seconds: number, eligible: boolean, reason: string | null }}
 */
export function speedMetric(step) {
  const missing = (reason) => ({
    value: null,
    tokens: 0,
    seconds: 0,
    eligible: false,
    reason,
  });

  if (step.measurementVersion !== MEASUREMENT_VERSION) {
    return missing('legacy_cache');
  }
  if (
    !step.isComplete ||
    !Number.isFinite(step.totalTokPerSec) ||
    !(step.totalDurationSec >= MIN_SPEED_DURATION_SECONDS)
  ) {
    const reason = step.speedReason || 'incomplete_or_invalid_timing';
    return missing(step.isCompactionStep && reason === 'incomplete_or_invalid_timing'
      ? 'compaction_timing_unavailable'
      : reason);
  }

  return {
    value: step.totalTokPerSec,
    tokens: step.outputTokens,
    seconds: step.totalDurationSec,
    eligible:
      step.speedSampleEligible === true &&
      !step.isCompactionStep &&
      !step.isImageGenStep,
    reason: step.speedReason,
  };
}

/**
 * 提取单个步骤的首字后流式输出速度（`outputTokens / nativeStreamSec`）。
 * 仅作可选单步辅助指标展示，不影响全请求 TPS 与会话加权均速；
 * 复用 `MIN_SPEED_DURATION_SECONDS` (0.5s) 物理时长下限过滤缓冲整包返回的畸高样本。
 *
 * @param {object} step 标准化步骤对象
 * @returns {{ value: number | null, tokens: number, thinkingTokens: number, seconds: number, bufferedHint: boolean, reason: string | null }}
 */
export function streamSpeedMetric(step) {
  const missing = (reason) => ({
    value: null,
    tokens: 0,
    thinkingTokens: 0,
    seconds: 0,
    bufferedHint: false,
    reason,
  });

  if (!step || step.measurementVersion !== MEASUREMENT_VERSION) {
    return missing('legacy_cache');
  }
  if (step.isImageGenStep) {
    return missing('stream_timing_unavailable');
  }
  const hardReason = step.speedReason;
  if (
    hardReason === 'canceled' ||
    hardReason === 'error' ||
    hardReason === 'interrupted' ||
    hardReason === 'invalid_output_tokens' ||
    hardReason === 'inconsistent_timing'
  ) {
    return missing(hardReason);
  }
  if (!step.isComplete || !Number.isFinite(step.totalDurationSec) || !(step.totalDurationSec > 0)) {
    const reason = hardReason || 'incomplete_or_invalid_timing';
    return missing(
      step.isCompactionStep && reason === 'incomplete_or_invalid_timing'
        ? 'compaction_timing_unavailable'
        : reason
    );
  }
  if (!validCount(step.outputTokens)) {
    return missing('invalid_output_tokens');
  }
  const streamSec = step.nativeStreamSec;
  if (streamSec === null || streamSec === undefined || !Number.isFinite(streamSec) || streamSec < 0) {
    return missing('stream_timing_unavailable');
  }
  if (streamSec < MIN_SPEED_DURATION_SECONDS) {
    return missing('short_stream_timing');
  }
  if (
    streamSec > step.totalDurationSec + 0.01 ||
    (step.nativeTtftSec !== null &&
      Number.isFinite(step.nativeTtftSec) &&
      step.nativeTtftSec > step.totalDurationSec + 0.01)
  ) {
    return missing('inconsistent_timing');
  }

  const thinkingTokens = validCount(step.thinkingTokens) ? Number(step.thinkingTokens) : 0;
  const bufferedHint = Boolean(
    step.hasToolCalls &&
      thinkingTokens > 0 &&
      Number.isFinite(step.thinkingDurationSec) &&
      step.thinkingDurationSec > streamSec + 0.5
  );

  return {
    value: step.outputTokens / streamSec,
    tokens: step.outputTokens,
    thinkingTokens,
    seconds: streamSec,
    bufferedHint,
    reason: null,
  };
}

/**
 * 创建用于聚合多步骤吞吐率的累加器初始状态。
 *
 * @returns {{ tokens: number, seconds: number, sampleCount: number, excludedCount: number, excludedReasons: Record<string, number> }}
 */
export function createSpeedAccumulator() {
  return {
    tokens: 0,
    seconds: 0,
    sampleCount: 0,
    excludedCount: 0,
    excludedReasons: {},
  };
}

/**
 * 将单个步骤的速度指标累加到汇总累加器中（自动跳过上下文压缩步骤）。
 *
 * @param {ReturnType<typeof createSpeedAccumulator>} acc 速度累加器
 * @param {object} step 标准化步骤对象
 */
export function accumulateSpeed(acc, step) {
  if (step.isCompactionStep || step.isImageGenStep) {
    return;
  }
  const metric = speedMetric(step);
  if (metric.eligible) {
    acc.tokens += metric.tokens;
    acc.seconds += metric.seconds;
    acc.sampleCount++;
  } else {
    acc.excludedCount++;
    acc.excludedReasons[metric.reason] =
      (acc.excludedReasons[metric.reason] || 0) + 1;
  }
}

/**
 * 完成速度累加并计算加权平均吞吐率（`总输出 Tokens / 总有效耗时秒数`）。
 *
 * @param {ReturnType<typeof createSpeedAccumulator>} acc 速度累加器
 * @returns {ReturnType<typeof createSpeedAccumulator> & { avgTokPerSec: number | null }}
 */
export function finishSpeed(acc) {
  return {
    ...acc,
    avgTokPerSec: acc.seconds > 0 ? acc.tokens / acc.seconds : null,
  };
}

/**
 * 一次性汇总一组步骤的整体吞吐率指标。
 *
 * @param {Array<object>} steps 步骤列表
 * @returns {ReturnType<typeof finishSpeed>}
 */
export function summarizeSpeed(steps) {
  const acc = createSpeedAccumulator();
  for (const step of steps) {
    accumulateSpeed(acc, step);
  }
  return finishSpeed(acc);
}

/**
 * 汇总一组步骤的平均原生首字延迟（TTFT）。
 * 仅纳入非压缩、当前测量版本、已完成且 `0 <= nativeTtftSec <= totalDurationSec + 0.01` 的有效样本。
 *
 * @param {Array<object>} steps 步骤列表
 * @returns {{ sampleCount: number, avgSec: number | null }}
 */
export function summarizeTtft(steps) {
  const values = steps
    .filter(
      (s) =>
        !s.isCompactionStep &&
        !s.isImageGenStep &&
        s.measurementVersion === MEASUREMENT_VERSION &&
        s.isComplete &&
        Number.isFinite(s.totalDurationSec) &&
        Number.isFinite(s.nativeTtftSec) &&
        s.nativeTtftSec >= 0 &&
        s.nativeTtftSec <= s.totalDurationSec + 0.01
    )
    .map((s) => s.nativeTtftSec);

  const avgSec = values.length
    ? values.reduce((a, b) => a + b, 0) / values.length
    : null;

  return {
    sampleCount: values.length,
    avgSec,
  };
}

/** 标志着原始轨迹步骤已进入终态的状态枚举集合（兼容 Connect RPC 与 transcript.jsonl） */
const LIVE_TERMINAL_STATUSES = new Set([
  'CORTEX_STEP_STATUS_DONE',
  'CORTEX_STEP_STATUS_CLEARED',
  'CORTEX_STEP_STATUS_ERROR',
  'CORTEX_STEP_STATUS_CANCELED',
  'CORTEX_STEP_STATUS_CANCELLED',
  'DONE',
  'CLEARED',
  'ERROR',
  'CANCELED',
  'CANCELLED',
]);

/**
 * 判断原始步骤状态是否属于等待人工确认或审批状态。
 *
 * @param {unknown} status
 * @returns {boolean}
 */
function isWaitingStepStatus(status) {
  const s = String(status || '').toUpperCase();
  return (
    s.includes('WAIT') ||
    s.includes('CONFIRM') ||
    s.includes('APPROV') ||
    s.includes('BLOCKED')
  );
}

/**
 * 判断单个原始轨迹步骤是否已执行完毕。
 *
 * @param {object} step
 * @returns {boolean}
 */
function isRawStepComplete(step) {
  if (!step || typeof step !== 'object') return true;
  if (typeof step.status === 'string' && step.status.trim()) {
    return LIVE_TERMINAL_STATUSES.has(step.status.trim().toUpperCase());
  }
  return Boolean(
    step.metadata?.completedAt ||
      step.metadata?.finishedGeneratingAt ||
      step.completed_at ||
      step.completedAt
  );
}

function getRawStepStartMs(step) {
  const m = step?.metadata || {};
  return Math.floor(
    parseIsoMs(m.createdAt || m.viewableAt || step?.created_at || step?.createdAt) || 0
  );
}

function getRawStepFinishMs(step) {
  const m = step?.metadata || {};
  const explicitEnd = parseIsoMs(
    m.completedAt || m.finishedGeneratingAt || step?.completed_at || step?.completedAt
  );
  if (explicitEnd > 0) return Math.floor(explicitEnd);
  if (typeof step?.content === 'string') {
    const mCompleted = step.content.match(/^Completed At:\s*(\S+)/m);
    if (mCompleted && mCompleted[1]) {
      const parsed = parseIsoMs(mCompleted[1]);
      if (parsed > 0) return Math.floor(parsed);
    }
  }
  return 0;
}

function getRawStepEndMs(step) {
  const finishMs = getRawStepFinishMs(step);
  if (finishMs > 0) return finishMs;
  const m = step?.metadata || {};
  return Math.floor(
    parseIsoMs(m.viewableAt || m.createdAt || step?.created_at || step?.createdAt) || 0
  );
}

function getStepStableId(step, fallbackIdx) {
  const idx =
    step?.step_index ??
    step?.stepIndex ??
    step?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
  return idx !== undefined && idx !== null ? idx : fallbackIdx;
}

/**
 * 反转义 `transcript.jsonl` 或工具参数中可能被二次 JSON 序列化的字段值。
 *
 * @param {unknown} val
 * @returns {unknown}
 */
function unwrapArgValue(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // 半流式或非标准 JSON 回退至正则反转义
    }
  }
  return trimmed
    .replace(/^"+|"+$/g, '')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .replace(/\\n/g, ' ')
    .replace(/\\r/g, '');
}

function unwrapArgString(val) {
  const unwrapped = unwrapArgValue(val);
  if (typeof unwrapped === 'string') return unwrapped.trim();
  if (typeof unwrapped === 'number' && Number.isFinite(unwrapped)) return String(unwrapped);
  return '';
}

/**
 * 截取路径末尾的文件或目录基名（兼容 Windows 反斜杠、`file://` URI 及二次转义字符串）。
 *
 * @param {unknown} rawPath
 * @returns {string}
 */
function shortBasename(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  let cleaned = unwrapArgString(rawPath).replace(/^file:\/\/\/?/i, '');
  try {
    if (cleaned.includes('%')) {
      cleaned = decodeURIComponent(cleaned);
    }
  } catch {
    // 忽略 URI 解码异常
  }
  cleaned = cleaned.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

/**
 * 将多行或含 Markdown 标记的文本清洗为紧凑的单行预览摘要。
 *
 * @param {unknown} rawText
 * @param {number} [maxLen=52]
 * @param {boolean} [takeLastLine=false]
 * @returns {string}
 */
function cleanSingleLineSnippet(rawText, maxLen = 52, takeLastLine = false) {
  if (typeof rawText !== 'string' || !rawText.trim()) return '';
  const lines = rawText
    .split(/\r?\n/)
    .map((l) =>
      l
        .replace(/^[#>*\-\d.\s]+/, '')
        .replace(/[`*_~]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(Boolean);
  if (lines.length === 0) return '';
  const target = takeLastLine ? lines[lines.length - 1] : lines[0];
  return target.length > maxLen ? `${target.slice(0, maxLen - 1)}…` : target;
}

/**
 * 从可能尚未流式接收完毕的半截 JSON 字符串中按字段名提取字符串值。
 *
 * @param {string} rawJson
 * @param {string[]} keys
 * @returns {string}
 */
function extractPartialJsonStringField(rawJson, keys) {
  if (typeof rawJson !== 'string' || !rawJson) return '';
  for (const key of keys) {
    const re = new RegExp(`"${key}"\\s*:\\s*"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)`, 'i');
    const m = rawJson.match(re);
    if (m && m[1]) {
      return m[1]
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
        .replace(/\\n/g, ' ')
        .replace(/\\r/g, '')
        .trim();
    }
  }
  return '';
}

function getStepPlannerToolCalls(step) {
  if (Array.isArray(step?.plannerResponse?.toolCalls)) {
    return step.plannerResponse.toolCalls;
  }
  if (Array.isArray(step?.tool_calls)) {
    return step.tool_calls;
  }
  if (Array.isArray(step?.toolCalls)) {
    return step.toolCalls;
  }
  return [];
}

function getStepResponseText(step) {
  const p = step?.plannerResponse || {};
  return String(p.modifiedResponse || p.response || step?.content || '').trim();
}

function getStepThinkingText(step) {
  const p = step?.plannerResponse || {};
  return String(p.rawThinking || p.thinking || step?.thinking || '').trim();
}

function isPlannerStep(step) {
  const t = String(step?.type || '').toUpperCase();
  return (
    t === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' ||
    t === 'PLANNER_RESPONSE' ||
    Boolean(step?.plannerResponse) ||
    Array.isArray(step?.tool_calls)
  );
}

function isCheckpointStep(step) {
  const t = String(step?.type || '').toUpperCase();
  if (
    t === 'CORTEX_STEP_TYPE_CHECKPOINT' ||
    t === 'CHECKPOINT' ||
    t.includes('CHECKPOINT') ||
    Boolean(step?.checkpoint && typeof step.checkpoint === 'object')
  ) {
    return true;
  }
  if (t.includes('SYSTEM') && typeof step?.content === 'string') {
    return /^\s*#\s*Resuming from a compaction\b/i.test(step.content);
  }
  return false;
}

function isAuxiliaryMetaStep(step) {
  const t = String(step?.type || '').toUpperCase();
  return t.includes('MEMENTO') || t.includes('EPHEMERAL');
}

/**
 * 解析工具调用对象或半流式 JSON 参数，返回适合界面单行展示的中文动作标签与详情描述。
 *
 * @param {object|null|undefined} rawToolCall
 * @param {object|null|undefined} [fallbackStep=null]
 * @returns {{ toolName: string, isAskUser: boolean, label: string, detail: string }}
 */
export function summarizeToolCall(rawToolCall, fallbackStep = null) {
  const stepToolCall = fallbackStep?.metadata?.toolCall || {};
  const stepType = String(fallbackStep?.type || '').toUpperCase();
  let rawName = String(
    rawToolCall?.name ||
      rawToolCall?.toolName ||
      rawToolCall?.function?.name ||
      stepToolCall?.name ||
      ''
  ).trim();

  if (!rawName) {
    if (
      stepType.includes('RUN_COMMAND') ||
      stepType.includes('COMMAND_STATUS') ||
      fallbackStep?.runCommand
    ) {
      rawName = 'run_command';
    } else if (stepType.includes('INVOKE_SUBAGENT') || fallbackStep?.invokeSubagent) {
      rawName = 'invoke_subagent';
    } else if (
      stepType.includes('VIEW_FILE') ||
      stepType.includes('READ_FILE') ||
      fallbackStep?.viewFile ||
      fallbackStep?.readFile
    ) {
      rawName = 'read_file';
    } else if (
      stepType.includes('CODE_ACTION') ||
      stepType.includes('EDIT_FILE') ||
      fallbackStep?.codeAction ||
      fallbackStep?.editFile
    ) {
      rawName = 'edit_file';
    } else if (stepType.includes('GREP_SEARCH') || fallbackStep?.grepSearch) {
      rawName = 'grep_search';
    } else if (
      stepType.includes('FIND_BY_NAME') ||
      stepType === 'CORTEX_STEP_TYPE_FIND' ||
      fallbackStep?.findByName
    ) {
      rawName = 'find_by_name';
    } else if (stepType.includes('SEARCH_WEB') || fallbackStep?.searchWeb) {
      rawName = 'search_web';
    } else if (stepType.includes('GENERATE_IMAGE') || fallbackStep?.generateImage) {
      rawName = 'generate_image';
    }
  }

  const nameLower = rawName.toLowerCase().replace(/^default_api:/, '');
  let args = {};
  let rawArgsStr = '';

  const candidateArgs =
    rawToolCall?.args ??
    rawToolCall?.arguments ??
    rawToolCall?.argumentsJson ??
    rawToolCall?.function?.arguments ??
    stepToolCall?.argumentsJson;

  if (candidateArgs && typeof candidateArgs === 'object') {
    args = candidateArgs;
  } else if (typeof candidateArgs === 'string' && candidateArgs.trim()) {
    rawArgsStr = candidateArgs.trim();
    try {
      const parsed = JSON.parse(rawArgsStr);
      if (parsed && typeof parsed === 'object') args = parsed;
    } catch {
      // 半流式 JSON 尚未闭合，后续通过正则提取关键字段
    }
  }

  const stepPayload =
    fallbackStep?.runCommand ||
    fallbackStep?.commandStatus ||
    fallbackStep?.viewFile ||
    fallbackStep?.readFile ||
    fallbackStep?.viewFileOutline ||
    fallbackStep?.viewCodeItem ||
    fallbackStep?.codeAction ||
    fallbackStep?.editFile ||
    fallbackStep?.replaceFileContent ||
    fallbackStep?.writeToFile ||
    fallbackStep?.grepSearch ||
    fallbackStep?.findByName ||
    fallbackStep?.listDir ||
    fallbackStep?.searchWeb ||
    fallbackStep?.readUrlContent ||
    null;

  const pickField = (keys) => {
    for (const k of keys) {
      const fromArgs = unwrapArgString(args?.[k]);
      if (fromArgs) return fromArgs;
      const camelKey = k.charAt(0).toLowerCase() + k.slice(1);
      const fromArgsCamel = unwrapArgString(args?.[camelKey]);
      if (fromArgsCamel) return fromArgsCamel;
      if (stepPayload && typeof stepPayload === 'object') {
        const fromStep = unwrapArgString(stepPayload[k] ?? stepPayload[camelKey]);
        if (fromStep) return fromStep;
      }
    }
    return extractPartialJsonStringField(rawArgsStr, keys);
  };

  if (
    nameLower === 'run_command' ||
    nameLower === 'command_status' ||
    nameLower === 'send_command_input'
  ) {
    const summary = pickField(['toolSummary', 'Description', 'Summary']);
    const cmd = pickField(['CommandLine', 'Command', 'command']);
    const cmdSnippet = cleanSingleLineSnippet(cmd, 48);
    const detail =
      summary && cmdSnippet && summary !== cmdSnippet
        ? `${summary} (${cmdSnippet})`
        : summary || cmdSnippet || '';
    return {
      toolName: nameLower,
      actionKey: 'run_command',
      isAskUser: false,
      label: 'Run Command',
      detail,
    };
  }

  if (
    nameLower === 'read_file' ||
    nameLower === 'view_file' ||
    nameLower === 'view_file_outline' ||
    nameLower === 'view_code_item' ||
    nameLower === 'read_notebook'
  ) {
    const file = shortBasename(
      pickField(['Path', 'AbsolutePath', 'AbsolutePathUri', 'FilePath', 'File', 'Uri'])
    );
    const startLine = pickField(['StartLine', 'startLine']);
    const endLine = pickField(['EndLine', 'endLine']);
    const rangeSuffix =
      startLine && endLine
        ? `:${startLine}-${endLine}`
        : startLine
          ? `:${startLine}+`
          : '';
    return {
      toolName: nameLower,
      actionKey: 'read_file',
      isAskUser: false,
      label: 'Read File',
      detail: file ? `${file}${rangeSuffix}` : '',
    };
  }

  if (
    nameLower === 'edit_file' ||
    nameLower === 'replace_file_content' ||
    nameLower === 'multi_replace_file_content' ||
    nameLower === 'edit_notebook'
  ) {
    const file = shortBasename(
      pickField(['Path', 'TargetFile', 'AbsolutePath', 'AbsolutePathUri', 'FilePath', 'Uri'])
    );
    return {
      toolName: nameLower,
      actionKey: 'edit_file',
      isAskUser: false,
      label: 'Edit File',
      detail: file || '',
    };
  }

  if (nameLower === 'write_file' || nameLower === 'write_to_file') {
    const file = shortBasename(
      pickField(['Path', 'TargetFile', 'AbsolutePath', 'AbsolutePathUri', 'FilePath', 'Uri'])
    );
    return {
      toolName: nameLower,
      actionKey: 'write_file',
      isAskUser: false,
      label: 'Write File',
      detail: file || '',
    };
  }

  if (nameLower === 'grep_search' || nameLower === 'ripgrep') {
    const query = pickField(['Query', 'Pattern', 'query']);
    const searchPath = shortBasename(pickField(['SearchPath', 'DirectoryPath', 'Path']));
    const detail =
      query && searchPath
        ? `${cleanSingleLineSnippet(query, 32)} (${searchPath})`
        : cleanSingleLineSnippet(query, 48) || searchPath || '';
    return {
      toolName: nameLower,
      actionKey: 'grep_search',
      isAskUser: false,
      label: 'Search Code',
      detail,
    };
  }

  if (nameLower === 'find_by_name' || nameLower === 'list_dir') {
    const pattern = pickField(['Pattern', 'Query']);
    const dir = shortBasename(pickField(['SearchDirectory', 'DirectoryPath', 'Path']));
    return {
      toolName: nameLower,
      actionKey: 'find_file',
      isAskUser: false,
      label: 'Find Files',
      detail: pattern && dir ? `${pattern} (${dir})` : pattern || dir || '',
    };
  }

  if (nameLower === 'search_web' || nameLower === 'read_url_content' || nameLower === 'fetch_url') {
    const isUrl = nameLower.includes('url');
    const target = pickField(['query', 'Query', 'Url', 'url']);
    return {
      toolName: nameLower,
      actionKey: isUrl ? 'read_url' : 'search_web',
      isAskUser: false,
      label: isUrl ? 'Read Web' : 'Web Search',
      detail: cleanSingleLineSnippet(target, 52) || '',
    };
  }

  if (nameLower === 'generate_image') {
    const imgName =
      pickField(['ImageName', 'imageName']) ||
      String(fallbackStep?.generateImage?.imageName || '').trim();
    const ratio =
      pickField(['AspectRatio', 'aspectRatio']) ||
      String(fallbackStep?.generateImage?.aspectRatio || '').trim();
    const detail = imgName && ratio ? `${imgName} (${ratio})` : imgName || ratio || '';
    return {
      toolName: nameLower,
      actionKey: 'generate_image',
      isAskUser: false,
      label: '生成图片',
      detail,
    };
  }

  if (nameLower === 'invoke_subagent') {
    const subSpec = fallbackStep?.invokeSubagent?.subagents?.[0] || {};
    const role =
      pickField(['Role', 'role']) ||
      String(subSpec.role || '').trim() ||
      pickField(['TypeName', 'typeName']) ||
      String(subSpec.typeName || '').trim();
    return {
      toolName: nameLower,
      actionKey: 'invoke_subagent',
      isAskUser: false,
      label: 'Invoke Subagent',
      detail: role || '',
    };
  }

  if (nameLower === 'send_message') {
    const recipient = pickField(['Recipient', 'recipient']);
    return {
      toolName: nameLower,
      actionKey: 'send_message',
      isAskUser: false,
      label: 'Message Subagent',
      detail: recipient ? recipient.slice(0, 8) : '',
    };
  }

  if (nameLower === 'manage_subagents' || nameLower === 'define_subagent') {
    const subName = pickField(['Name', 'Action', 'action']);
    return {
      toolName: nameLower,
      actionKey: 'manage_subagents',
      isAskUser: false,
      label: 'Manage Subagents',
      detail: subName || '',
    };
  }

  if (nameLower === 'swarm') {
    const action = pickField(['action', 'Action']).toLowerCase();
    const memberName = pickField(['name', 'Name']).replace(/^@+/, '').trim();
    if (action === 'add') {
      const rawTasks = unwrapArgValue(args?.tasks);
      const rawCount = Number(unwrapArgValue(args?.n) || 0);
      const shardCount = Array.isArray(rawTasks) && rawTasks.length > 1
        ? rawTasks.length
        : rawCount > 1
          ? Math.floor(rawCount)
          : 0;
      const detail = memberName
        ? shardCount > 1
          ? `@${memberName}-1..${shardCount}`
          : `@${memberName}`
        : '';
      return {
        toolName: nameLower,
        actionKey: 'swarm_add',
        isAskUser: false,
        label: 'Spawn Swarm Worker',
        detail,
      };
    }
    if (action === 'title') {
      return {
        toolName: nameLower,
        actionKey: 'swarm_title',
        isAskUser: false,
        label: 'Name Swarm',
        detail: cleanSingleLineSnippet(pickField(['title', 'Title']), 44) || '',
      };
    }
    if (action === 'kill') {
      return {
        toolName: nameLower,
        actionKey: 'swarm_kill',
        isAskUser: false,
        label: 'Terminate Worker',
        detail: memberName ? `@${memberName}` : '',
      };
    }
    if (action === 'model') {
      const target = memberName ? `@${memberName}` : '@coordinator';
      const nextModel = pickField(['model', 'Model']);
      return {
        toolName: nameLower,
        actionKey: 'swarm_model',
        isAskUser: false,
        label: 'Switch Worker Model',
        detail: nextModel ? `${target} -> ${nextModel}` : target,
      };
    }
    if (action === 'channel') {
      const op = pickField(['op', 'Op']);
      const ch = pickField(['channel', 'Channel']).replace(/^#+/, '').trim();
      return {
        toolName: nameLower,
        actionKey: 'swarm_channel',
        isAskUser: false,
        label: 'Swarm Channel',
        detail: ch ? `${op ? `${op} ` : ''}#${ch}` : op || '',
      };
    }
    return {
      toolName: nameLower,
      actionKey: 'swarm_status',
      isAskUser: false,
      label: 'Inspect Swarm',
      detail: action || 'status',
    };
  }

  if (nameLower === 'post_message') {
    const channel = pickField(['channel', 'Channel']).replace(/^#+/, '').trim();
    const textSnippet = cleanSingleLineSnippet(pickField(['text', 'Text']), 48);
    const detail =
      channel && channel !== 'main'
        ? `[#${channel}]${textSnippet ? ` ${textSnippet}` : ''}`
        : textSnippet || '';
    return {
      toolName: nameLower,
      actionKey: 'post_message',
      isAskUser: false,
      label: 'Post to Board',
      detail,
    };
  }

  if (nameLower === 'read_board') {
    const rawStatus = unwrapArgValue(args?.status) ?? pickField(['status']);
    const isStatus = String(rawStatus).trim().toLowerCase() === 'true';
    const rawSeqs = unwrapArgValue(args?.seqs);
    const seqsLabel =
      Array.isArray(rawSeqs) && rawSeqs.length > 0
        ? `${rawSeqs
            .slice(0, 4)
            .map((n) => `#${String(unwrapArgValue(n) ?? n).trim()}`)
            .join(', ')}${rawSeqs.length > 4 ? '…' : ''}`
        : '';
    const sinceVal = unwrapArgValue(args?.since) ?? pickField(['since']);
    const channel = pickField(['channel', 'Channel']).replace(/^#+/, '').trim();
    const detail = isStatus
      ? 'status'
      : [
          channel && channel !== 'main' ? `#${channel}` : '',
          seqsLabel ||
            (sinceVal !== undefined && sinceVal !== null && String(sinceVal).trim() !== ''
              ? `#${String(sinceVal).trim()}+`
              : ''),
        ]
          .filter(Boolean)
          .join(' ');
    return {
      toolName: nameLower,
      actionKey: 'read_board',
      isAskUser: false,
      label: 'Read Board',
      detail,
    };
  }

  if (nameLower === 'swarm_wait') {
    const sinceVal = unwrapArgValue(args?.since) ?? pickField(['since']);
    const detail =
      sinceVal !== undefined && sinceVal !== null && String(sinceVal).trim() !== ''
        ? `#${String(sinceVal).trim()}+`
        : '';
    return {
      toolName: nameLower,
      actionKey: 'swarm_wait',
      isAskUser: false,
      isSwarmWait: true,
      label: 'Waiting on Board',
      detail,
    };
  }

  if (nameLower === 'manage_task') {
    const action = pickField(['Action', 'action']);
    const taskId = pickField(['TaskId', 'taskId']);
    return {
      toolName: nameLower,
      actionKey: 'manage_task',
      isAskUser: false,
      label: 'Background Task',
      detail: taskId ? `${action || 'status'} (${taskId})` : action || '',
    };
  }

  if (nameLower === 'schedule') {
    const dur = pickField(['DurationSeconds']);
    const cron = pickField(['CronExpression']);
    return {
      toolName: nameLower,
      actionKey: 'schedule',
      isAskUser: false,
      label: 'Scheduled Task',
      detail: dur ? `${dur}s` : cron || '',
    };
  }

  if (nameLower === 'ask_question') {
    const rawQuestions = unwrapArgValue(args?.questions);
    const qText =
      (Array.isArray(rawQuestions) ? rawQuestions[0]?.question : '') ||
      extractPartialJsonStringField(
        typeof args?.questions === 'string' ? args.questions : rawArgsStr,
        ['question']
      );
    return {
      toolName: nameLower,
      actionKey: 'ask_question',
      isAskUser: true,
      label: 'Waiting for Input',
      detail: cleanSingleLineSnippet(qText, 50) || '',
    };
  }

  if (nameLower === 'search_marketplace' || nameLower === 'list_plugin_accounts') {
    const rawQueries = unwrapArgValue(args?.queries);
    const q = Array.isArray(rawQueries) ? rawQueries.join(', ') : '';
    return {
      toolName: nameLower,
      actionKey: 'search_marketplace',
      isAskUser: false,
      label: 'Query Plugin',
      detail: cleanSingleLineSnippet(q, 48) || '',
    };
  }

  if (isMcpToolItem(nameLower)) {
    const mcpClean = nameLower.replace(/^mcp[_-]/i, '').replace(/_/g, ' · ');
    return {
      toolName: nameLower,
      actionKey: 'mcp_tool',
      isAskUser: false,
      label: 'Call MCP',
      detail: mcpClean || '',
    };
  }

  return {
    toolName: nameLower || 'tool',
    actionKey: 'tool_call',
    isAskUser: false,
    label: 'Call Tool',
    detail: nameLower || '',
  };
}

/**
 * 从当前正在运行的会话原始步骤数组 (`rawSteps`，兼容 `GetCascadeTrajectory` 与 `transcript.jsonl`) 中提取模型实时动作摘要。
 *
 * 状态判定覆盖完整 Agent 循环：
 * 1. 轨迹为空或刚创建：显示“准备推理”；
 * 2. 末尾步骤未完成 (`!isRawStepComplete(lastStep)`)：
 *    - 若为 `CHECKPOINT`：显示“上下文压缩”；
 *    - 若为 `PLANNER_RESPONSE`：按 `toolCalls -> response -> thinking -> 首字等待` 优先级提取当前流式动作；
 *    - 若为工具执行步骤：结合 `status` 判定是否处于“等待确认”，并回溯最近一次 `PLANNER_RESPONSE` 匹配对应的工具名与 `[m/n]` 批次进度；
 * 3. 末尾步骤已完成 (`DONE`) 但会话仍处于 `RUNNING`：
 *    - 若最近一次 `PLANNER_RESPONSE` 声明了 `N` 个工具调用，而其后仅有 `M < N` 个完成步骤，则判定第 `M + 1` 个工具正在执行中；
 *    - 若 `M >= N`（全部工具已返回结果）或末尾为 `USER_INPUT`，则判定模型正在汇总工具结果并准备下一轮推理。
 *
 * @param {Array<object>} [rawSteps=[]]
 * @param {boolean} [isRunning=false]
 * @param {number} [fallbackStartMs=0]
 * @returns {{
 *   phase: 'thinking' | 'responding' | 'tool' | 'waiting' | 'compacting',
 *   label: string,
 *   detail: string,
 *   stepProgress: string,
 *   startedAtMs: number,
 *   signature: string
 * } | null}
 */
export function getMaxMeaningfulStepIndex(rawSteps = []) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return -1;
  let idx = rawSteps.length - 1;
  while (idx > 0 && isAuxiliaryMetaStep(rawSteps[idx]) && isRawStepComplete(rawSteps[idx])) {
    idx--;
  }
  const numId = Number(getStepStableId(rawSteps[idx], idx));
  return Number.isFinite(numId) ? numId : idx;
}

const ACTIVITY_NON_SUCCESS_STEP_STATUS_RE =
  /(?:ERROR|INVALID|CLEARED|CANCELED|CANCELLED|INTERRUPTED|FAILED)/i;
const ACTIVITY_TOOL_CALL_FAILED_OR_PENDING_RE =
  /(?:ERROR|CANCEL|FAIL|INTERRUPT|INVALID|WAIT|PEND|RUN|GENERAT|IN_PROGRESS|STREAM)/i;
const ACTIVITY_SERVER_RESTART_ENVELOPE_RE =
  /^\[Message\](?:(?!\bcontent=)[^\r\n])*\bsender=system\b(?:(?!\bcontent=)[^\r\n])*\bcontent=\[Notice\]\s*All your (?:subagents and )?background tasks have been stopped due to server restart\b/i;
const ACTIVITY_SERVER_RESTART_BARE_NOTICE_RE =
  /^\[Notice\]\s*All your (?:subagents and )?background tasks have been stopped due to server restart\b/i;

function isActivityServerRestartNotice(msg) {
  const trimmed = String(msg || '').trim();
  if (!trimmed) return false;
  return (
    ACTIVITY_SERVER_RESTART_ENVELOPE_RE.test(trimmed) ||
    ACTIVITY_SERVER_RESTART_BARE_NOTICE_RE.test(trimmed)
  );
}

function hasActivityToolCallFailedOrPending(toolCall) {
  const tcSt = typeof toolCall?.status === 'string' ? toolCall.status.trim().toUpperCase() : '';
  return Boolean(tcSt && ACTIVITY_TOOL_CALL_FAILED_OR_PENDING_RE.test(tcSt));
}

function parseActivityBgToolArgs(toolCall) {
  const rawArgs =
    toolCall?.args ??
    toolCall?.arguments ??
    toolCall?.argumentsJson ??
    toolCall?.function?.arguments;
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  const rawStr = String(rawArgs || '').trim();
  if (!rawStr || !rawStr.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(rawStr);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isDaemonBackgroundTaskStep(step) {
  if (!step || typeof step !== 'object') return false;
  const td = step.taskDetails || step.task_details || null;
  if (td?.isDaemon === true || td?.is_daemon === true) return true;
  const args = parseActivityBgToolArgs(step?.metadata?.toolCall);
  if (args && (args.IsDaemon === true || args.isDaemon === true || args.is_daemon === true)) {
    return true;
  }
  return false;
}

function extractActivityBgRawStartMs(step, td) {
  const m = step?.metadata || {};
  return (
    parseIsoMs(m.createdAt || m.viewableAt || step?.created_at || step?.createdAt) ||
    parseIsoMs(td?.movedToBackgroundAt) ||
    0
  );
}

function extractActivityBgRawEndOrStartMs(step) {
  const m = step?.metadata || {};
  const endMs = parseIsoMs(m.completedAt || m.finishedGeneratingAt || step?.completed_at || step?.completedAt);
  if (endMs > 0) return endMs;
  if (typeof step?.content === 'string') {
    const mCompleted = step.content.match(/^Completed At:\s*(\S+)/m);
    if (mCompleted && mCompleted[1]) {
      const parsed = parseIsoMs(mCompleted[1]);
      if (parsed > 0) return parsed;
    }
  }
  return parseIsoMs(m.createdAt || m.viewableAt || step?.created_at || step?.createdAt) || 0;
}

function extractActivityBgOriginCid(step) {
  return String(
    step?.metadata?.sourceTrajectoryStepInfo?.cascadeId ||
      step?.metadata?.cascadeId ||
      ''
  )
    .trim()
    .toLowerCase();
}

function isActivityBgSignalAfterCandidate(sig, cand, allowSameStepFallback = false) {
  if (Number.isFinite(sig.stepIdx) && Number.isFinite(cand.stepIdx)) {
    if (sig.stepIdx > cand.stepIdx) return true;
    if (sig.stepIdx < cand.stepIdx) return false;
  }
  if (sig.timeMs > 0 && cand.startMs > 0) {
    if (sig.timeMs > cand.startMs) return true;
    if (sig.timeMs < cand.startMs) return false;
  }
  return allowSameStepFallback ? sig.order >= cand.order : sig.order > cand.order;
}

/**
 * Extracts active non-daemon background tasks from trajectory steps while filtering out tasks
 * deterministically terminated by a later successful `manage_task(Action=kill|cancel)` call
 * or a system `[Notice] All your (subagents and )?background tasks have been stopped due to server restart` notice.
 *
 * @param {object[]} [rawSteps=[]]
 * @returns {Array<{ taskId: string, title: string, startedAtMs: number }>}
 */
export function extractActiveBackgroundTasks(rawSteps = []) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return [];
  const candidates = [];
  const kills = [];
  const restarts = [];

  for (let i = 0; i < rawSteps.length; i++) {
    const st = rawSteps[i];
    if (!st || typeof st !== 'object') continue;
    const rawStepIdx = Number(st.stepIndex ?? st.idx);
    const stepIdx = Number.isFinite(rawStepIdx) ? rawStepIdx : NaN;
    const originCid = extractActivityBgOriginCid(st);

    const td = st.taskDetails || st.task_details || null;
    if (td && typeof td === 'object') {
      const statusStr = String(td.status ?? '').trim().toUpperCase();
      const isRunningTask =
        statusStr === '2' ||
        statusStr === 'TASK_STATUS_RUNNING' ||
        statusStr === 'RUNNING';
      if (isRunningTask && !isDaemonBackgroundTaskStep(st)) {
        const taskId = String(td.taskId || td.task_id || '').trim();
        const title = String(td.title || td.summary || td.description || taskId || 'Background task').trim();
        const startMs = extractActivityBgRawStartMs(st, td);
        candidates.push({
          order: i,
          stepIdx,
          originCid,
          taskId,
          normId: taskId.toLowerCase(),
          title,
          startedAtMs: Math.floor(startMs),
          startMs,
        });
      }
    }

    const tc = st?.metadata?.toolCall;
    const toolName = String(tc?.name || tc?.function?.name || '')
      .trim()
      .replace(/^default_api:/i, '')
      .toLowerCase();
    const stepStatus = String(st?.status || '').trim().toUpperCase();
    const stepFailed = Boolean(stepStatus && ACTIVITY_NON_SUCCESS_STEP_STATUS_RE.test(stepStatus));
    if (
      toolName === 'manage_task' &&
      !stepFailed &&
      !hasActivityToolCallFailedOrPending(tc) &&
      (!stepStatus || /DONE|COMPLETED|SUCCESS/i.test(stepStatus) || stepStatus === '3')
    ) {
      const args = parseActivityBgToolArgs(tc);
      const action = String(args?.Action || args?.action || '').trim().toLowerCase();
      const targetId = String(args?.TaskId || args?.taskId || args?.task_id || '').trim().toLowerCase();
      if ((action === 'kill' || action === 'cancel') && targetId) {
        kills.push({
          order: i,
          stepIdx,
          originCid,
          taskId: targetId,
          timeMs: extractActivityBgRawEndOrStartMs(st),
        });
      }
    }

    const typeStr = String(st?.type || '').toUpperCase();
    if (typeStr.includes('SYSTEM_MESSAGE') || st.systemMessage) {
      const msg = String(
        st.systemMessage?.message || (typeof st.content === 'string' ? st.content : '') || ''
      );
      if (msg && isActivityServerRestartNotice(msg)) {
        restarts.push({
          order: i,
          stepIdx,
          originCid,
          timeMs: extractActivityBgRawEndOrStartMs(st),
        });
      }
    }
  }

  if (candidates.length === 0) return [];

  const tasks = [];
  for (const cand of candidates) {
    let terminated = false;
    for (const r of restarts) {
      if (cand.originCid && r.originCid && cand.originCid !== r.originCid) continue;
      if (isActivityBgSignalAfterCandidate(r, cand, false)) {
        terminated = true;
        break;
      }
    }
    if (!terminated) {
      for (const kill of kills) {
        const sameOrigin = !cand.originCid || !kill.originCid || cand.originCid === kill.originCid;
        const normId = cand.normId;
        const exactMatch = Boolean(normId && kill.taskId === normId && (normId.includes('/') || sameOrigin));
        let shortMatch = false;
        if (!exactMatch && sameOrigin) {
          if (!kill.taskId.includes('/')) {
            shortMatch =
              (Boolean(normId) && normId.endsWith(`/${kill.taskId}`)) ||
              (!normId && Number.isFinite(cand.stepIdx) && kill.taskId === `task-${cand.stepIdx}`);
          } else if (normId && !normId.includes('/')) {
            shortMatch = cand.originCid
              ? kill.taskId === `${cand.originCid}/${normId}`
              : kill.taskId.endsWith(`/${normId}`);
          } else if (!normId && Number.isFinite(cand.stepIdx) && cand.originCid) {
            shortMatch = kill.taskId === `${cand.originCid}/task-${cand.stepIdx}`;
          }
        }
        if (!exactMatch && !shortMatch) continue;
        if (isActivityBgSignalAfterCandidate(kill, cand, true)) {
          terminated = true;
          break;
        }
      }
    }
    if (!terminated) {
      tasks.push({
        taskId: cand.taskId,
        title: cand.title,
        startedAtMs: cand.startedAtMs,
      });
    }
  }
  return tasks;
}

export function extractLiveActivity(rawSteps = [], isRunning = false, fallbackStartMs = 0) {
  if (!isRunning) return null;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    const startMs = Math.floor(fallbackStartMs || 0);
    return {
      phase: 'thinking',
      actionKey: 'thinking',
      waitingApproval: false,
      detailKey: '',
      label: 'Reasoning',
      detail: '',
      stepProgress: '',
      startedAtMs: startMs,
      signature: `init:0`,
    };
  }

  const hasBracketPrefix = (text) => /^\[\d+\s*\/\s*\d+\]/.test(String(text || '').trim());

  let lastPlannerIdx = -1;
  let lastUserIdx = -1;
  let lastCheckpointIdx = -1;
  for (let i = rawSteps.length - 1; i >= 0; i--) {
    const st = rawSteps[i];
    const t = String(st?.type || '').toUpperCase();
    if (lastCheckpointIdx === -1 && isCheckpointStep(st)) {
      lastCheckpointIdx = i;
    }
    if (lastPlannerIdx === -1 && isPlannerStep(st)) {
      lastPlannerIdx = i;
    }
    if (lastUserIdx === -1 && t.includes('USER_INPUT')) {
      lastUserIdx = i;
    }
    if (lastPlannerIdx !== -1 && lastUserIdx !== -1 && lastCheckpointIdx !== -1) break;
  }

  // 忽略末尾已完成的辅助元数据步骤（如 MEMENTO / EPHEMERAL_MESSAGE），避免掩盖正在运行或刚完成的压缩/工具步骤
  let lastIdx = rawSteps.length - 1;
  while (lastIdx > 0 && isAuxiliaryMetaStep(rawSteps[lastIdx]) && isRawStepComplete(rawSteps[lastIdx])) {
    lastIdx--;
  }
  const lastStep = rawSteps[lastIdx];
  const lastStepId = getStepStableId(lastStep, lastIdx);
  const lastComplete = isRawStepComplete(lastStep);

  // 情况 A：最后一个有效步骤本身尚未完成（正在流式生成、正在上下文压缩或正在执行工具）
  if (!lastComplete) {
    const prevStepEndMs =
      lastIdx > 0
        ? getRawStepFinishMs(rawSteps[lastIdx - 1]) || getRawStepEndMs(rawSteps[lastIdx - 1])
        : 0;
    const startMs =
      getRawStepStartMs(lastStep) || prevStepEndMs || Math.floor(fallbackStartMs || 0);

    if (isCheckpointStep(lastStep)) {
      return {
        phase: 'compacting',
        actionKey: 'compacting',
        waitingApproval: false,
        detailKey: '',
        label: 'Context Compaction',
        detail: '',
        stepProgress: '',
        startedAtMs: startMs,
        signature: `compacting:${lastStepId}`,
      };
    }

    if (isPlannerStep(lastStep)) {
      const tools = getStepPlannerToolCalls(lastStep);
      const respText = getStepResponseText(lastStep);
      const thinkText = getStepThinkingText(lastStep);

      if (tools.length > 0) {
        const activeTool = tools[tools.length - 1];
        const info = summarizeToolCall(activeTool, lastStep);
        const stepProgress =
          tools.length > 1 && !hasBracketPrefix(info.detail) ? `${tools.length}/${tools.length}` : '';
        const phase = info.isAskUser || info.isSwarmWait ? 'waiting' : 'tool';
        return {
          phase,
          toolName: info.toolName,
          actionKey: info.actionKey,
          waitingApproval: false,
          detailKey: '',
          label: info.label,
          detail: info.detail,
          stepProgress,
          startedAtMs: startMs,
          signature: `planner-tool:${lastStepId}:${tools.length}:${info.actionKey}:${info.detail}`,
        };
      }

      if (respText.length > 0) {
        const snippet = cleanSingleLineSnippet(respText, 52, true);
        return {
          phase: 'responding',
          actionKey: 'responding',
          waitingApproval: false,
          detailKey: '',
          label: 'Generating Reply',
          detail: snippet,
          stepProgress: '',
          startedAtMs: startMs,
          signature: `responding:${lastStepId}:${snippet}`,
        };
      }

      if (thinkText.length > 0) {
        const snippet = cleanSingleLineSnippet(thinkText, 52, true);
        return {
          phase: 'thinking',
          actionKey: 'thinking',
          waitingApproval: false,
          detailKey: '',
          label: 'Reasoning',
          detail: snippet,
          stepProgress: '',
          startedAtMs: startMs,
          signature: `thinking:${lastStepId}:${snippet}`,
        };
      }

      return {
        phase: 'thinking',
        actionKey: 'thinking',
        waitingApproval: false,
        detailKey: '',
        label: 'Reasoning',
        detail: '',
        stepProgress: '',
        startedAtMs: startMs,
        signature: `waiting-ttft:${lastStepId}`,
      };
    }

    // 末尾是未完成的工具执行步骤（仅关联压缩边界之后的最近一轮 PLANNER_RESPONSE）
    let matchedPlannerTool = null;
    let stepProgress = '';
    if (lastPlannerIdx >= 0 && lastPlannerIdx > lastUserIdx && lastPlannerIdx > lastCheckpointIdx) {
      const pTools = getStepPlannerToolCalls(rawSteps[lastPlannerIdx]);
      const toolStepsAfterPlanner = [];
      for (let k = lastPlannerIdx + 1; k <= lastIdx; k++) {
        const kt = String(rawSteps[k]?.type || '').toUpperCase();
        if (!kt.includes('CHECKPOINT') && !kt.includes('MEMENTO') && !kt.includes('EPHEMERAL')) {
          toolStepsAfterPlanner.push(rawSteps[k]);
        }
      }
      const toolIdx = toolStepsAfterPlanner.length - 1;
      if (toolIdx >= 0 && toolIdx < pTools.length) {
        matchedPlannerTool = pTools[toolIdx];
        if (pTools.length > 1) {
          stepProgress = `${toolIdx + 1}/${pTools.length}`;
        }
      }
    }

    const info = summarizeToolCall(matchedPlannerTool, lastStep);
    if (hasBracketPrefix(info.detail)) {
      stepProgress = '';
    }
    const waiting = isWaitingStepStatus(lastStep?.status) || info.isAskUser || Boolean(info.isSwarmWait);
    const waitingApproval = Boolean(waiting && !info.isAskUser && !info.isSwarmWait);
    const resolvedStartMs = startMs || prevStepEndMs || 0;
    const label = waitingApproval ? `Waiting for Approval · ${info.label}` : info.label;

    return {
      phase: waiting ? 'waiting' : 'tool',
      toolName: info.toolName,
      actionKey: info.actionKey,
      waitingApproval,
      detailKey: '',
      label,
      detail: info.detail,
      stepProgress,
      startedAtMs: resolvedStartMs,
      signature: `step-run:${lastStepId}:${waiting}:${info.actionKey}:${stepProgress}:${info.detail}`,
    };
  }

  // 情况 A2：最新关键里程碑是已完成态 (DONE) 的上下文压缩步骤（如 transcript.jsonl 写入的 CHECKPOINT
  // 或 RPC 压缩刚完成正组装压缩后上下文准备下一轮推理），严禁穿透回溯到压缩前的旧工具操作
  if (lastCheckpointIdx >= 0 && lastCheckpointIdx > lastPlannerIdx && lastCheckpointIdx > lastUserIdx) {
    let hasPostCheckpointToolStep = false;
    for (let k = lastCheckpointIdx + 1; k <= lastIdx; k++) {
      const kt = String(rawSteps[k]?.type || '').toUpperCase();
      if (
        !isCheckpointStep(rawSteps[k]) &&
        !isAuxiliaryMetaStep(rawSteps[k]) &&
        !kt.includes('GENERIC') &&
        !kt.includes('SYSTEM')
      ) {
        hasPostCheckpointToolStep = true;
        break;
      }
    }
    if (!hasPostCheckpointToolStep) {
      const cpStep = rawSteps[lastCheckpointIdx];
      const cpStepId = getStepStableId(cpStep, lastCheckpointIdx);
      const prevBeforeCpMs =
        lastCheckpointIdx > 0
          ? getRawStepFinishMs(rawSteps[lastCheckpointIdx - 1]) ||
            getRawStepEndMs(rawSteps[lastCheckpointIdx - 1])
          : 0;
      const cpFinishMs = getRawStepFinishMs(cpStep);
      const cpStartMs =
        cpFinishMs ||
        getRawStepStartMs(cpStep) ||
        prevBeforeCpMs ||
        Math.floor(fallbackStartMs || 0);
      return {
        phase: 'compacting',
        actionKey: 'compacting',
        waitingApproval: false,
        detailKey: cpFinishMs > 0 ? 'compaction_resuming' : '',
        label: 'Context Compaction',
        detail: cpFinishMs > 0 ? 'Compaction complete, resuming reasoning' : '',
        stepProgress: '',
        startedAtMs: cpStartMs,
        signature: cpFinishMs > 0 ? `compacting-done:${cpStepId}` : `compacting:${cpStepId}`,
      };
    }
  }

  // 情况 B：末尾步骤已是完成态 (DONE)，但整个会话仍处于 RUNNING 状态（仅在压缩边界之后匹配上一轮 PLANNER_RESPONSE）
  if (lastPlannerIdx >= 0 && lastPlannerIdx > lastUserIdx && lastPlannerIdx > lastCheckpointIdx) {
    const plannerStep = rawSteps[lastPlannerIdx];
    const plannerStepId = getStepStableId(plannerStep, lastPlannerIdx);
    const pTools = getStepPlannerToolCalls(plannerStep);
    const toolStepsAfterPlanner = [];
    for (let k = lastPlannerIdx + 1; k <= lastIdx; k++) {
      const kt = String(rawSteps[k]?.type || '').toUpperCase();
      if (!kt.includes('CHECKPOINT') && !kt.includes('MEMENTO') && !kt.includes('EPHEMERAL')) {
        toolStepsAfterPlanner.push(rawSteps[k]);
      }
    }
    const completedAfterPlanner = toolStepsAfterPlanner.length;

    // B1：上一轮 PLANNER_RESPONSE 发出的 N 个工具调用尚有未落盘完成的项 (completedAfterPlanner < N)
    if (pTools.length > 0 && completedAfterPlanner < pTools.length) {
      const currentTool = pTools[completedAfterPlanner];
      const info = summarizeToolCall(currentTool, null);
      const stepProgress =
        pTools.length > 1 && !hasBracketPrefix(info.detail)
          ? `${completedAfterPlanner + 1}/${pTools.length}`
          : '';
      // 优先采用上一已完成步骤的真实完成时刻，若为 transcript.jsonl 无完成时间戳则回退至步骤创建时刻
      const startMs =
        getRawStepFinishMs(lastStep) ||
        getRawStepFinishMs(plannerStep) ||
        getRawStepEndMs(lastStep) ||
        getRawStepEndMs(plannerStep) ||
        0;
      const phase = info.isAskUser || info.isSwarmWait ? 'waiting' : 'tool';

      return {
        phase,
        toolName: info.toolName,
        actionKey: info.actionKey,
        waitingApproval: false,
        detailKey: '',
        label: info.label,
        detail: info.detail,
        stepProgress,
        startedAtMs: startMs,
        signature: `pending-tool:${plannerStepId}:${completedAfterPlanner}:${info.actionKey}:${stepProgress}:${info.detail}`,
      };
    }

    // B2：上一轮发出的工具已全部执行完毕，按各自对应的工具完成步骤提取目标文件/命令
    if (pTools.length > 0 && completedAfterPlanner >= pTools.length) {
      const infos = pTools.map((t, idx) =>
        summarizeToolCall(t, toolStepsAfterPlanner[idx] || lastStep)
      );
      const swarmWaitInfo = infos.find((x) => x.isSwarmWait);
      if (swarmWaitInfo) {
        const startMs = getRawStepFinishMs(lastStep) || getRawStepEndMs(lastStep) || 0;
        return {
          phase: 'waiting',
          toolName: swarmWaitInfo.toolName,
          actionKey: swarmWaitInfo.actionKey,
          waitingApproval: false,
          detailKey: '',
          label: swarmWaitInfo.label,
          detail: swarmWaitInfo.detail,
          stepProgress: '',
          startedAtMs: startMs,
          signature: `swarm-wait:${lastStepId}:${swarmWaitInfo.detail}`,
        };
      }
      const lastToolInfo = infos[infos.length - 1];
      const allSameLabel = infos.every((x) => x.actionKey === lastToolInfo.actionKey);
      const detailsList = infos.map((x) => x.detail).filter(Boolean);
      const combinedDetail =
        infos.length > 1 && allSameLabel
          ? cleanSingleLineSnippet(detailsList.join(', '), 64)
          : lastToolInfo.detail || cleanSingleLineSnippet(detailsList.join(', '), 64);
      const stepProgress =
        pTools.length > 1 && !hasBracketPrefix(combinedDetail)
          ? `${pTools.length}/${pTools.length}`
          : '';
      const startMs = getRawStepFinishMs(lastStep) || getRawStepEndMs(lastStep) || 0;
      return {
        phase: 'thinking',
        toolName: lastToolInfo.toolName,
        actionKey: lastToolInfo.actionKey,
        waitingApproval: false,
        detailKey: '',
        label: lastToolInfo.label,
        detail: combinedDetail,
        stepProgress,
        startedAtMs: startMs,
        signature: `post-tool-think:${lastStepId}:${lastToolInfo.actionKey}:${combinedDetail}`,
      };
    }

    // B2.5：Connect RPC / SQLite 轨迹中工具作为独立步骤存在（plannerResponse.toolCalls 为空）时，直接提取最后一个工具步骤的目标文件/命令
    if (lastIdx > lastPlannerIdx) {
      const stepTypeUpper = String(lastStep?.type || '').toUpperCase();
      const hasStepToolMeta = Boolean(lastStep?.metadata?.toolCall?.name);
      if (!stepTypeUpper.includes('USER_INPUT') && (!stepTypeUpper.includes('GENERIC') || hasStepToolMeta)) {
        const lastInfo = summarizeToolCall(null, lastStep);
        if (lastInfo.toolName !== 'tool' || lastInfo.detail) {
          const startMs = getRawStepFinishMs(lastStep) || getRawStepEndMs(lastStep) || 0;
          if (lastInfo.isSwarmWait) {
            return {
              phase: 'waiting',
              toolName: lastInfo.toolName,
              actionKey: lastInfo.actionKey,
              waitingApproval: false,
              detailKey: '',
              label: lastInfo.label,
              detail: lastInfo.detail,
              stepProgress: '',
              startedAtMs: startMs,
              signature: `swarm-wait:${lastStepId}:${lastInfo.detail}`,
            };
          }
          return {
            phase: 'thinking',
            toolName: lastInfo.toolName,
            actionKey: lastInfo.actionKey,
            waitingApproval: false,
            detailKey: '',
            label: lastInfo.label,
            detail: lastInfo.detail,
            stepProgress: '',
            startedAtMs: startMs,
            signature: `post-step-tool:${lastStepId}:${lastInfo.actionKey}:${lastInfo.detail}`,
          };
        }
      }
    }

    // B3：末尾即为无工具调用的 PLANNER_RESPONSE（但会话仍处于 RUNNING），展示最新回复或思考摘要
    if (lastPlannerIdx === lastIdx) {
      const respText = getStepResponseText(plannerStep);
      const thinkText = getStepThinkingText(plannerStep);
      const startMs = getRawStepFinishMs(plannerStep) || getRawStepStartMs(plannerStep) || 0;
      if (respText.length > 0) {
        const snippet = cleanSingleLineSnippet(respText, 52, true);
        if (snippet) {
          return {
            phase: 'responding',
            actionKey: 'responding',
            waitingApproval: false,
            detailKey: '',
            label: 'Generating Reply',
            detail: snippet,
            stepProgress: '',
            startedAtMs: startMs,
            signature: `responding-done:${lastStepId}:${snippet}`,
          };
        }
      }
      if (thinkText.length > 0) {
        const snippet = cleanSingleLineSnippet(thinkText, 52, true);
        if (snippet) {
          return {
            phase: 'thinking',
            actionKey: 'thinking',
            waitingApproval: false,
            detailKey: '',
            label: 'Reasoning',
            detail: snippet,
            stepProgress: '',
            startedAtMs: startMs,
            signature: `thinking-done:${lastStepId}:${snippet}`,
          };
        }
      }
    }
  }

  // B4：末尾是 USER_INPUT 或普通完成步骤
  const startMs = getRawStepFinishMs(lastStep) || getRawStepStartMs(lastStep) || 0;
  return {
    phase: 'thinking',
    actionKey: 'thinking',
    waitingApproval: false,
    detailKey: '',
    label: 'Reasoning',
    detail: '',
    stepProgress: '',
    startedAtMs: startMs,
    signature: `post-step-think:${lastStepId}`,
  };
}

/**
 * 识别并规范化蜂群（Native Swarm）工蜂节点的身份信息，剥离冗余的 `Swarm Worker (<name>)` 包裹。
 *
 * @param {{ role?: string, typeName?: string, agentScriptName?: string, memberName?: string }} [input={}]
 * @returns {{ isSwarmWorker: boolean, memberName: string, isMonitor: boolean, isNarrator: boolean, isAuxiliary: boolean }}
 */
export function parseSwarmWorkerRole(input = {}) {
  const rawRole = String(input?.role || '').trim();
  const rawType = String(input?.typeName || '').trim().toLowerCase();
  const rawScript = String(input?.agentScriptName || '').trim();
  const explicitMember = String(input?.memberName || '').trim();

  const wrapperMatch = rawRole.match(/^Swarm\s+Worker\s*\(([^)]+)\)\s*$/i);
  const isSwarmWorker = Boolean(
    explicitMember || wrapperMatch || rawType === 'worker' || rawType === 'swarm_worker'
  );
  if (!isSwarmWorker) {
    return {
      isSwarmWorker: false,
      memberName: '',
      isMonitor: false,
      isNarrator: false,
      isAuxiliary: false,
    };
  }

  const candidate =
    explicitMember ||
    (wrapperMatch ? wrapperMatch[1] : '') ||
    rawScript ||
    (rawRole.toLowerCase() !== 'worker' && rawRole.toLowerCase() !== 'swarm worker' ? rawRole : '');
  const memberName = String(candidate || '').replace(/^@+/, '').trim();
  const isMonitor = /^monitor(?:-\d+)?$/i.test(memberName);
  const isNarrator = /^narrator(?:-\d+)?$/i.test(memberName);
  return {
    isSwarmWorker: true,
    memberName,
    isMonitor,
    isNarrator,
    isAuxiliary: isMonitor || isNarrator,
  };
}

/**
 * 判断原始轨迹步骤是否已调用 `swarm_wait` 进入留言板待命状态（且后续尚未收到新的用户提问或系统唤醒消息）。
 *
 * @param {Array<object>} [rawSteps=[]]
 * @returns {boolean}
 */
export function isParkedOnSwarmWait(rawSteps = []) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return false;
  let lastIdx = rawSteps.length - 1;
  while (lastIdx > 0 && isAuxiliaryMetaStep(rawSteps[lastIdx]) && isRawStepComplete(rawSteps[lastIdx])) {
    lastIdx--;
  }
  let lastPlannerIdx = -1;
  for (let i = lastIdx; i >= 0; i--) {
    const st = rawSteps[i];
    const t = String(st?.type || '').trim().toUpperCase();
    if (t.includes('USER_INPUT') || t.includes('SYSTEM_MESSAGE') || isCheckpointStep(st)) {
      return false;
    }
    if (isPlannerStep(st)) {
      lastPlannerIdx = i;
      break;
    }
  }
  if (lastPlannerIdx < 0) return false;

  const pTools = getStepPlannerToolCalls(rawSteps[lastPlannerIdx]);
  if (
    pTools.some((tc) => {
      const n = String(tc?.name || tc?.toolName || tc?.function?.name || '')
        .trim()
        .toLowerCase()
        .replace(/^default_api:/, '');
      return n === 'swarm_wait';
    })
  ) {
    return true;
  }

  for (let k = lastPlannerIdx + 1; k <= lastIdx; k++) {
    const st = rawSteps[k];
    const toolName = String(st?.metadata?.toolCall?.name || '')
      .trim()
      .toLowerCase()
      .replace(/^default_api:/, '');
    if (toolName === 'swarm_wait') return true;
    const rawContent = String(st?.content || '').trim();
    if (/Waiting for a message that calls on you|Waiting for any message posted after/i.test(rawContent)) {
      return true;
    }
  }
  return false;
}

function parseSwarmToolArgs(rawToolCall) {
  if (!rawToolCall || typeof rawToolCall !== 'object') return null;
  const direct = rawToolCall.args || rawToolCall.arguments;
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
    return direct;
  }
  const rawJson =
    typeof rawToolCall.argumentsJson === 'string'
      ? rawToolCall.argumentsJson
      : typeof direct === 'string'
        ? direct
        : typeof rawToolCall.function?.arguments === 'string'
          ? rawToolCall.function.arguments
          : '';
  if (!rawJson.trim()) return null;
  try {
    const parsed = JSON.parse(rawJson);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeSwarmToolName(rawToolCall) {
  return String(
    rawToolCall?.name || rawToolCall?.toolName || rawToolCall?.function?.name || ''
  )
    .trim()
    .toLowerCase()
    .replace(/^default_api:/, '');
}

function isSwarmStepCompletedSuccess(step) {
  const st = typeof step?.status === 'string' ? step.status.trim().toUpperCase() : '';
  if (st) {
    if (!LIVE_TERMINAL_STATUSES.has(st)) {
      return false;
    }
    if (st.includes('ERROR') || st.includes('CANCEL') || st.includes('FAIL')) {
      return false;
    }
  }
  const tcSt =
    typeof step?.metadata?.toolCall?.status === 'string'
      ? step.metadata.toolCall.status.trim().toUpperCase()
      : '';
  if (tcSt) {
    if (
      tcSt.includes('ERROR') ||
      tcSt.includes('CANCEL') ||
      tcSt.includes('FAIL') ||
      /(?:WAIT|PEND|RUN|GENERAT|IN_PROGRESS|STREAM)/i.test(tcSt)
    ) {
      return false;
    }
  }
  return true;
}

function extractSwarmCallIntent(rawToolCall) {
  const args = parseSwarmToolArgs(rawToolCall);
  if (!args || typeof args.action !== 'string') return null;
  const action = args.action.trim().toLowerCase();
  if (action === 'title') {
    if (typeof args.title !== 'string') return null;
    const nextTitle = args.title.trim();
    if (!nextTitle) return null;
    return { action: 'title', value: nextTitle, sig: `title:${nextTitle}` };
  }
  if (action === 'kill') {
    if (typeof args.name !== 'string') return null;
    const member = args.name.trim().replace(/^@+/, '').toLowerCase();
    if (!member) return null;
    return { action: 'kill', value: member, sig: `kill:${member}` };
  }
  return null;
}

/**
 * 从原始轨迹 RPC 步骤中提取 Native Swarm 元数据（纯 RPC 解析，无需读取远端磁盘 `members.json`）：
 * - `title`：最后一次成功调用 `swarm(action: "title")` 设置的蜂群标题；
 * - `killedMembers`：被 `swarm(action: "kill")` 终止的工蜂成员名（小写去 `@`）及其终止时间戳映射。
 *
 * @param {Array<object>} [rawSteps=[]]
 * @returns {{ title?: string, killedMembers?: Record<string, number> } | null}
 */
export function extractSwarmMetaFromSteps(rawSteps = []) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return null;

  const executedToolCallIds = new Set();
  for (const st of rawSteps) {
    const tc = st?.metadata?.toolCall;
    if (!tc || normalizeSwarmToolName(tc) !== 'swarm') continue;
    const tcId = String(tc.id || tc.toolCallId || '').trim();
    if (tcId) {
      executedToolCallIds.add(tcId);
    }
  }

  let title = '';
  const killedMap = new Map();

  const applyIntent = (intent, stepMs) => {
    if (!intent) return;
    if (intent.action === 'title') {
      title = intent.value;
    } else if (intent.action === 'kill') {
      const prevMs = killedMap.get(intent.value);
      killedMap.set(intent.value, prevMs === undefined ? stepMs : Math.max(prevMs, stepMs));
    }
  };

  for (let i = 0; i < rawSteps.length; i++) {
    const st = rawSteps[i];
    if (!st || typeof st !== 'object') continue;
    const stepMs =
      parseIsoMs(st?.metadata?.completedAt || st?.metadata?.createdAt || st?.created_at) || 0;

    const execTc = st?.metadata?.toolCall;
    if (execTc && normalizeSwarmToolName(execTc) === 'swarm') {
      if (isSwarmStepCompletedSuccess(st)) {
        applyIntent(extractSwarmCallIntent(execTc), stepMs);
      }
      continue;
    }

    if (!isSwarmStepCompletedSuccess(st)) continue;
    const plannerCalls = getStepPlannerToolCalls(st);
    if (plannerCalls.length === 0) continue;

    // 收集同一轮次内无 toolCall.id 的执行步骤签名，防止失败或进行中的无 ID 执行步骤回落误触发 planner 提案
    let turnIdlessExecCounts = null;
    for (const tc of plannerCalls) {
      if (normalizeSwarmToolName(tc) !== 'swarm') continue;
      const tcId = String(tc?.id || tc?.toolCallId || '').trim();
      if (tcId && executedToolCallIds.has(tcId)) {
        continue;
      }
      const intent = extractSwarmCallIntent(tc);
      if (!intent) continue;
      if (!tcId) {
        if (!turnIdlessExecCounts) {
          turnIdlessExecCounts = new Map();
          for (let j = i + 1; j < rawSteps.length; j++) {
            const nextSt = rawSteps[j];
            if (!nextSt || typeof nextSt !== 'object') continue;
            const nt = String(nextSt.type || '').trim().toUpperCase();
            if (
              isPlannerStep(nextSt) ||
              nt.includes('USER_INPUT') ||
              nt.includes('SYSTEM_MESSAGE') ||
              isCheckpointStep(nextSt)
            ) {
              break;
            }
            const nextExecTc = nextSt?.metadata?.toolCall;
            if (!nextExecTc || normalizeSwarmToolName(nextExecTc) !== 'swarm') continue;
            const nextExecId = String(nextExecTc.id || nextExecTc.toolCallId || '').trim();
            if (nextExecId) continue;
            const nextIntent = extractSwarmCallIntent(nextExecTc);
            if (!nextIntent) continue;
            turnIdlessExecCounts.set(
              nextIntent.sig,
              (turnIdlessExecCounts.get(nextIntent.sig) || 0) + 1
            );
          }
        }
        const matchedCount = turnIdlessExecCounts.get(intent.sig) || 0;
        if (matchedCount > 0) {
          turnIdlessExecCounts.set(intent.sig, matchedCount - 1);
          continue;
        }
      }
      applyIntent(intent, stepMs);
    }
  }

  if (!title && killedMap.size === 0) return null;
  let killedMembers = null;
  if (killedMap.size > 0) {
    killedMembers = {};
    for (const [member, killMs] of killedMap.entries()) {
      Object.defineProperty(killedMembers, member, {
        value: killMs,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return {
    ...(title ? { title } : {}),
    ...(killedMembers ? { killedMembers } : {}),
  };
}


