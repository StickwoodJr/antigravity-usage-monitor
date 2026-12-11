import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EFFICIENCY_TELEMETRY_VERSION,
  annotateCacheBreaks,
  classifyToolCategory,
  extractModelSteps,
  extractThinkingLevelFromLabel,
  inferThinkingLevelFromTokens,
  normalizeThinkingLevel,
} from '../trajectory-metrics.mjs';
import {
  createQuotaLedger,
  reconcileStepsWithLedger,
} from '../backend/quota-ledger.mjs';
import { createQuotaReservationTracker } from '../backend/quota-reservation.mjs';
import {
  computeQuotaEfficiency,
  resolveEfficiencyTimeWindow,
} from '../backend/quota-efficiency.mjs';
import { dispatchBridgeApiRequest } from '../backend/api-actions.mjs';

const T0 = Date.parse('2026-11-28T10:00:00Z');
const RESET_5H = Date.parse('2026-11-28T15:00:00Z');
const RESET_WK = Date.parse('2026-12-05T10:00:00Z');

function makeRawModelStep({
  createdAtMs = T0,
  durationSec = 4,
  status = 'CORTEX_STEP_STATUS_DONE',
  model = 'claude-sonnet-5-5',
  modelDisplayName = 'Claude Sonnet 5.5',
  inputTokens = 1000,
  cacheReadTokens = 19000,
  outputTokens = 400,
  thinkingTokens = 0,
  responseTokens = null,
  toolCalls = null,
  plannerConfig = null,
  isCompaction = false,
} = {}) {
  const createdAt = new Date(createdAtMs).toISOString();
  const completedAt = new Date(createdAtMs + durationSec * 1000).toISOString();
  const plannerResponse = {
    response: 'Done.',
    thinkingTokens,
    ...(responseTokens !== null ? { responseTokens } : {}),
    ...(toolCalls ? { toolCalls } : {}),
  };
  const chatModel = {
    model,
    modelDisplayName,
    usage: {
      model,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingOutputTokens: thinkingTokens,
    },
    ...(plannerConfig ? { plannerConfig } : {}),
  };
  return {
    type: isCompaction ? 'CORTEX_STEP_TYPE_CHECKPOINT' : 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status,
    plannerResponse,
    metadata: {
      createdAt,
      completedAt,
      finishedGeneratingAt: completedAt,
      modelUsage: {
        model,
        inputTokens,
        cacheReadTokens,
        outputTokens,
      },
      generatorMetadata: [
        {
          chatModel,
          ...(plannerConfig ? { plannerConfig } : {}),
        },
      ],
    },
  };
}

test('trajectory-metrics: extractModelSteps emits stepStatus, toolProfile (+failed), thinkingLevel priority, orchestratorMeta, and cacheBreak', () => {
  const rawSteps = [
    // Turn 1: config thinkingLevel takes precedence over label & tokens, plus mixed tool calls + 2 failed results
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      userInput: {
        items: [{ text: 'Implement feature' }],
      },
      metadata: {
        createdAt: new Date(T0 - 1000).toISOString(),
      },
    },
    makeRawModelStep({
      createdAtMs: T0,
      model: 'claude-sonnet-5-5',
      modelDisplayName: 'Claude Sonnet 5.5 (Low)',
      inputTokens: 1000,
      cacheReadTokens: 19000,
      outputTokens: 600,
      thinkingTokens: 0,
      plannerConfig: {
        reasoningEffort: 'high',
        planModel: 'gemini-4-pro-orchestrator',
        planExecuteConfig: { executionModel: 'gemini-4-hydrogen' },
      },
      toolCalls: [
        { name: 'edit_file' },
        { name: 'read_file' },
        { name: 'run_command' },
        { name: 'invoke_subagent' },
        { name: 'mcp_github_search' },
      ],
    }),
    // Failed command tool result (non-zero exitCode)
    {
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      status: 'CORTEX_STEP_STATUS_DONE',
      runCommand: { exitCode: 1 },
      metadata: { createdAt: new Date(T0 + 5000).toISOString() },
    },
    // Failed tool result (ERROR status)
    {
      type: 'CORTEX_STEP_TYPE_TOOL_RESULT',
      status: 'CORTEX_STEP_STATUS_ERROR',
      toolResult: { isError: true },
      metadata: { createdAt: new Date(T0 + 6000).toISOString() },
    },
    // Step 2: idle_ttl cache break (>= 300s gap, hit rate drops from 95% to 5%) + label thinkingLevel
    makeRawModelStep({
      createdAtMs: T0 + 400_000,
      model: 'claude-sonnet-5-5',
      modelDisplayName: 'Claude Sonnet 5.5 (Medium)',
      inputTokens: 19000,
      cacheReadTokens: 1000,
      outputTokens: 300,
      thinkingTokens: 0,
    }),
    // Step 3: Warm cache restored + inferred thinkingLevel (off when thinkingTokens = 0)
    makeRawModelStep({
      createdAtMs: T0 + 420_000,
      model: 'claude-sonnet-5-5',
      modelDisplayName: 'Claude Sonnet 5.5',
      inputTokens: 1000,
      cacheReadTokens: 19000,
      outputTokens: 500,
      thinkingTokens: 0,
    }),
    // Step 4: model_switch cache break + canceled status
    makeRawModelStep({
      createdAtMs: T0 + 430_000,
      status: 'CORTEX_STEP_STATUS_CANCELED',
      model: 'gemini-4-neon',
      modelDisplayName: 'Gemini 4 Neon',
      inputTokens: 18000,
      cacheReadTokens: 2000,
      outputTokens: 500,
      thinkingTokens: 350,
    }),
    // Step 5: error status
    makeRawModelStep({
      createdAtMs: T0 + 440_000,
      status: 'CORTEX_STEP_STATUS_ERROR',
      model: 'gemini-4-neon',
      modelDisplayName: 'Gemini 4 Neon',
      inputTokens: 500,
      cacheReadTokens: 19500,
      outputTokens: 100,
      thinkingTokens: 0,
    }),
    // Step 6: interrupted status
    makeRawModelStep({
      createdAtMs: T0 + 450_000,
      status: 'CORTEX_STEP_STATUS_INTERRUPTED',
      model: 'gemini-4-neon',
      modelDisplayName: 'Gemini 4 Neon',
      inputTokens: 500,
      cacheReadTokens: 19500,
      outputTokens: 100,
      thinkingTokens: 0,
    }),
  ];

  const extracted = extractModelSteps(rawSteps);
  assert.equal(extracted.length, 6);

  // Step 1 assertions
  const s0 = extracted[0];
  assert.equal(s0.efficiencyTelemetryVersion, EFFICIENCY_TELEMETRY_VERSION);
  assert.equal(s0.stepStatus, 'done');
  assert.equal(s0.thinkingLevel, 'high');
  assert.equal(s0.thinkingLevelSource, 'config');
  assert.deepEqual(s0.toolProfile, {
    total: 5,
    edit: 1,
    read: 1,
    exec: 1,
    delegate: 1,
    mcp: 1,
    failed: 2,
  });
  assert.ok(s0.orchestratorMeta);
  assert.equal(s0.orchestratorMeta.planModel, 'gemini-4-pro-orchestrator');
  assert.equal(s0.orchestratorMeta.execModel, 'gemini-4-hydrogen');

  // Step 2 assertions: label thinking + idle_ttl cacheBreak
  const s1 = extracted[1];
  assert.equal(s1.thinkingLevel, 'medium');
  assert.equal(s1.thinkingLevelSource, 'label');
  assert.equal(s1.toolProfile, undefined);
  assert.ok(s1.cacheBreak?.isBreak);
  assert.equal(s1.cacheBreak.cause, 'idle_ttl');
  assert.ok(s1.cacheBreak.gapSec >= 300);
  assert.ok(s1.cacheBreak.wastedInputTokens > 10000);

  // Step 3 assertions: inferred thinkingLevel ('off')
  const s2 = extracted[2];
  assert.equal(s2.thinkingLevel, 'off');
  assert.equal(s2.thinkingLevelSource, 'inferred');

  // Step 4 assertions: model_switch cacheBreak + canceled + inferred high thinking
  const s3 = extracted[3];
  assert.equal(s3.stepStatus, 'canceled');
  assert.equal(s3.thinkingLevelSource, 'inferred');
  assert.ok(['high', 'xhigh', 'medium'].includes(s3.thinkingLevel));
  assert.ok(s3.cacheBreak?.isBreak);
  assert.equal(s3.cacheBreak.cause, 'model_switch');

  // Step 5 & 6 statuses
  assert.equal(extracted[4].stepStatus, 'error');
  assert.equal(extracted[5].stepStatus, 'interrupted');

  // Direct helper assertions for post_compaction & context_churn cacheBreaks
  const synthBreaks = annotateCacheBreaks([
    {
      createdAtMs: T0,
      modelKey: 'claude-sonnet-5-5',
      inputTokens: 1000,
      cacheReadTokens: 19000,
      isCompactionStep: true,
    },
    {
      createdAtMs: T0 + 10_000,
      modelKey: 'claude-sonnet-5-5',
      inputTokens: 18000,
      cacheReadTokens: 2000,
      isCompactionStep: false,
    },
    {
      createdAtMs: T0 + 20_000,
      modelKey: 'claude-sonnet-5-5',
      inputTokens: 1000,
      cacheReadTokens: 19000,
      isCompactionStep: false,
    },
    {
      createdAtMs: T0 + 35_000,
      modelKey: 'claude-sonnet-5-5',
      inputTokens: 16000,
      cacheReadTokens: 4000,
      isCompactionStep: false,
    },
  ]);
  assert.equal(synthBreaks[1].cacheBreak?.cause, 'post_compaction');
  assert.equal(synthBreaks[3].cacheBreak?.cause, 'context_churn');

  // Direct classifier sanity
  assert.equal(classifyToolCategory({ name: 'default_api:edit_file' }), 'edit');
  assert.equal(classifyToolCategory({ name: 'mcp_linear_list' }), 'mcp');
  assert.equal(normalizeThinkingLevel('very_high'), 'xhigh');
  assert.equal(extractThinkingLevelFromLabel('Claude Opus 5.5 (High)'), 'high');
  assert.equal(inferThinkingLevelFromTokens(0, 500), 'off');
});

test('quota-reservation + quota-ledger: calibrates variantRates, emits settled 5h deltas (excluding leases), and supports weekly-only pools', () => {
  const ledger = createQuotaLedger({ maxEntries: 100 });
  const emitted = [];
  const tracker = createQuotaReservationTracker({
    onSettledDelta: (entry) => {
      emitted.push(entry);
      ledger.recordDelta(entry);
    },
  });

  // 1. Seed 5h + weekly pool (Claude & GPT) AND weekly-only pool (Argon)
  const makePools = (claude5h, claudeWk, argonWk) =>
    new Map([
      [
        'Claude & GPT',
        {
          poolKey: 'Claude & GPT',
          has5h: true,
          hasWeekly: true,
          remainingFraction: 1 - claude5h / 100,
          usedPct: claude5h,
          resetTime: new Date(RESET_5H).toISOString(),
          weeklyRemainingFraction: 1 - claudeWk / 100,
          weeklyUsedPct: claudeWk,
          weeklyResetTime: new Date(RESET_WK).toISOString(),
        },
      ],
      [
        'Argon',
        {
          poolKey: 'Argon',
          has5h: false,
          hasWeekly: true,
          weeklyRemainingFraction: 1 - argonWk / 100,
          weeklyUsedPct: argonWk,
          weeklyResetTime: new Date(RESET_WK).toISOString(),
        },
      ],
    ]);

  const makeStats = ({ cHigh = 0, cLow = 0, cWk = 0, aHigh = 0, ts = T0 }) => {
    const c5hTotal = cHigh + cLow;
    return new Map([
      [
        'Claude & GPT',
        {
          cycle5h: { costUsd: c5hTotal, unpricedCalls: 0 },
          cycleWeekly: { costUsd: cWk, unpricedCalls: 0 },
          exactCost5hUsd: c5hTotal,
          exactCostWeeklyUsd: cWk,
          modelCosts5h: c5hTotal > 0 ? { 'Claude Sonnet 5.5': c5hTotal } : {},
          variantCosts5h: {
            ...(cHigh > 0 ? { 'Claude Sonnet 5.5::high': cHigh } : {}),
            ...(cLow > 0 ? { 'Claude Sonnet 5.5::low': cLow } : {}),
          },
          recent10m: {
            lastActivityMs: ts,
            activeSessionCount: 1,
            costUsd: 0.2,
            modes: ['single'],
            cascadeIds: ['cid-1'],
          },
        },
      ],
      [
        'Argon',
        {
          cycle5h: { costUsd: 0, unpricedCalls: 0 },
          cycleWeekly: { costUsd: aHigh, unpricedCalls: 0 },
          exactCost5hUsd: 0,
          exactCostWeeklyUsd: aHigh,
          modelCostsWeekly: aHigh > 0 ? { 'Gemini Argon': aHigh } : {},
          variantCostsWeekly: aHigh > 0 ? { 'Gemini Argon::high': aHigh } : {},
          recent10m: {
            lastActivityMs: ts,
            activeSessionCount: 1,
            costUsd: 0.2,
            modes: ['single'],
            cascadeIds: ['cid-argon'],
          },
        },
      ],
    ]);
  };

  // Bootstrap tick
  tracker.updatePools({
    endpointId: 'local',
    accountScope: 'user@test.dev',
    quotaPoolsMap: makePools(1.0, 1.0, 2.0),
    poolCycleStats: makeStats({ cHigh: 1.0, cWk: 1.0, aHigh: 1.0, ts: T0 }),
    quotaFetchedAtMs: T0,
    nowMs: T0,
  });

  // Two pure Claude Sonnet::high steps at ~2.0 %/$ (each +0.30% for +$0.15, below QR_MIN_JUMP_EXCESS_PCT=0.35)
  // Plus two Argon weekly-only steps (+0.2% for +$0.50)
  for (let i = 1; i <= 2; i += 1) {
    const t = T0 + i * 30_000;
    tracker.updatePools({
      endpointId: 'local',
      accountScope: 'user@test.dev',
      quotaPoolsMap: makePools(1.0 + i * 0.3, 1.0 + i * 0.1, 2.0 + i * 0.2),
      poolCycleStats: makeStats({
        cHigh: 1.0 + i * 0.15,
        cWk: 1.0 + i * 0.15,
        aHigh: 1.0 + i * 0.5,
        ts: t,
      }),
      quotaFetchedAtMs: t,
      nowMs: t,
    });
  }

  // Two pure Claude Sonnet::low steps at ~1.0 %/$ (each +0.15% for +$0.15)
  for (let i = 1; i <= 2; i += 1) {
    const t = T0 + (2 + i) * 30_000;
    tracker.updatePools({
      endpointId: 'local',
      accountScope: 'user@test.dev',
      quotaPoolsMap: makePools(1.6 + i * 0.15, 1.2 + i * 0.05, 2.4),
      poolCycleStats: makeStats({
        cHigh: 1.3,
        cLow: i * 0.15,
        cWk: 1.3 + i * 0.15,
        aHigh: 2.0,
        ts: t,
      }),
      quotaFetchedAtMs: t,
      nowMs: t,
    });
  }

  // Trigger a huge lease spike (+5.0% for +$0.05) — must NOT enter settled ledger
  const tLease = T0 + 180_000;
  const countBeforeLease = emitted.length;
  tracker.updatePools({
    endpointId: 'local',
    accountScope: 'user@test.dev',
    quotaPoolsMap: makePools(6.9, 1.3, 2.4),
    poolCycleStats: makeStats({
      cHigh: 1.35,
      cLow: 0.3,
      cWk: 1.65,
      aHigh: 2.0,
      ts: tLease,
    }),
    quotaFetchedAtMs: tLease,
    nowMs: tLease,
  });
  assert.equal(emitted.length, countBeforeLease, 'lease jump must not emit a settled ledger delta');

  // Verify Claude & GPT only emitted 5h entries (never weekly), and Argon emitted weekly entries
  const claudeEntries = ledger.getEntries({ pool: 'Claude & GPT' });
  assert.equal(claudeEntries.length, 4);
  assert.ok(claudeEntries.every((e) => e.win === '5h'));

  const argonEntries = ledger.getEntries({ pool: 'Argon' });
  assert.equal(argonEntries.length, 2);
  assert.ok(argonEntries.every((e) => e.win === 'weekly'));

  // Verify variantRates calibrated differently for ::high (~2.0) vs ::low (~1.0)
  const rateMap = tracker.getCalibratedRateMap('local', 'user@test.dev');
  const claudePoolRates = rateMap.pools['Claude & GPT'];
  assert.ok(claudePoolRates);
  assert.equal(claudePoolRates.isWeeklyOnly, false);
  assert.ok(claudePoolRates.variantRates5h['Claude Sonnet 5.5::high'].samples >= 2);
  assert.ok(claudePoolRates.variantRates5h['Claude Sonnet 5.5::low'].samples >= 2);
  assert.ok(
    claudePoolRates.variantRates5h['Claude Sonnet 5.5::high'].ratePctPerUsd >
      claudePoolRates.variantRates5h['Claude Sonnet 5.5::low'].ratePctPerUsd * 1.5
  );

  const argonPoolRates = rateMap.pools.Argon;
  assert.ok(argonPoolRates);
  assert.equal(argonPoolRates.isWeeklyOnly, true);
  assert.ok(argonPoolRates.variantRatesWeekly['Gemini Argon::high'].samples >= 2);

  // Verify reconcileStepsWithLedger scales observed interval steps to match ground-truth delta
  const reconciled = reconcileStepsWithLedger(
    [
      // Covered by first settled Claude 5h entry (T0 -> T0+30s, netDeltaPct = 0.4%)
      { createdAtMs: T0 + 10_000, poolKey: 'Claude & GPT', costUsd: 0.1, cascadeId: 'cid-1' },
      { createdAtMs: T0 + 20_000, poolKey: 'Claude & GPT', costUsd: 0.3, cascadeId: 'cid-1' },
      // Uncovered step -> falls back to 5h_calibrated
      { createdAtMs: T0 + 5_000_000, poolKey: 'Claude & GPT', costUsd: 0.5, cascadeId: 'cid-2' },
      // Uncalibrated pool -> falls back to api_usd_est
      { createdAtMs: T0 + 5_000_000, poolKey: 'Gemini', costUsd: 0.25, cascadeId: 'cid-3' },
    ],
    claudeEntries,
    (st) => {
      if (st.poolKey === 'Claude & GPT') {
        return { ratePctPerUsd: 2.0, win: '5h', basis: '5h_calibrated', isWeeklyOnly: false };
      }
      return { ratePctPerUsd: null, win: 'usd', basis: 'api_usd_est', isWeeklyOnly: false };
    }
  );
  assert.equal(reconciled[0].quotaBasis, '5h_observed');
  assert.equal(reconciled[1].quotaBasis, '5h_observed');
  assert.ok(Math.abs(reconciled[0].quotaPct + reconciled[1].quotaPct - 0.3) < 1e-6);
  assert.ok(Math.abs(reconciled[0].quotaPct - 0.075) < 1e-6);
  assert.ok(Math.abs(reconciled[1].quotaPct - 0.225) < 1e-6);
  assert.equal(reconciled[2].quotaBasis, '5h_calibrated');
  assert.ok(Math.abs(reconciled[2].quotaPct - 1.0) < 1e-6);
  assert.equal(reconciled[3].quotaBasis, 'api_usd_est');
  assert.ok(Math.abs(reconciled[3].quotaPct - 0.25) < 1e-6);
});

test('quota-efficiency: scores 0-100 against 30d median, penalizes aborts/tool errors, detects Handoff Sprints vs Long Compacted, leaves idle slots null, and computes all 5 cohorts', () => {
  const nowMs = Date.parse('2026-11-30T18:00:00Z');
  const rateMap = {
    pools: {
      'Claude & GPT': {
        isWeeklyOnly: false,
        rate5hPctPerUsd: 2.0,
        modelRates5h: { 'Claude Sonnet 5.5': { ratePctPerUsd: 2.0, samples: 5 } },
        variantRates5h: {
          'Claude Sonnet 5.5::low': { ratePctPerUsd: 1.5, samples: 5 },
          'Claude Sonnet 5.5::high': { ratePctPerUsd: 3.0, samples: 5 },
        },
      },
      Gemini: {
        isWeeklyOnly: false,
        rate5hPctPerUsd: 1.5,
        modelRates5h: { 'Gemini 4 Neon': { ratePctPerUsd: 1.5, samples: 5 } },
        variantRates5h: {},
      },
    },
  };

  const resolveStepModel = (st) => {
    const key = String(st?.modelKey || '').toLowerCase();
    if (key.includes('neon')) {
      return {
        modelId: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        baseLabel: 'Gemini 4 Neon',
        family: 'Gemini',
        pricing: { input: 2, cache: 0.2, output: 12 },
      };
    }
    if (key.includes('hydrogen')) {
      return {
        modelId: 'gemini-4-hydrogen',
        label: 'Gemini 4 Hydrogen',
        baseLabel: 'Gemini 4 Hydrogen',
        family: 'Gemini',
        pricing: { input: 0.5, cache: 0.05, output: 3 },
      };
    }
    return {
      modelId: 'claude-sonnet-5-5',
      label: 'Claude Sonnet 5.5',
      baseLabel: 'Claude Sonnet 5.5',
      family: 'Claude',
      pricing: { input: 3, cache: 0.3, output: 15 },
    };
  };

  // Conv A: Long Compacted + deep context + canceled step + failed tools (lower efficiency) at now - 5h
  const tLong = nowMs - 5 * 3600 * 1000;
  const convLong = {
    cascadeId: 'conv-long',
    rootConversationId: 'conv-long',
    title: 'Long Session',
    workspaceUri: 'file:///workspace/demo',
    steps: [
      {
        createdAtMs: tLong,
        modelKey: 'claude-sonnet-5-5',
        modelDisplayName: 'Claude Sonnet 5.5',
        thinkingLevel: 'high',
        stepStatus: 'done',
        isTurnStart: true,
        turnIndex: 1,
        inputTokens: 25000,
        cacheReadTokens: 140000,
        outputTokens: 1200,
        thinkingTokens: 900,
        responseTokens: 300,
        estimatedContextTokens: 165000,
        maxContextBudgetTokens: 256000,
        toolProfile: { total: 4, edit: 1, read: 2, exec: 1, delegate: 0, mcp: 0, failed: 3 },
        efficiencyTelemetryVersion: 1,
      },
      {
        createdAtMs: tLong + 60_000,
        modelKey: 'claude-sonnet-5-5',
        modelDisplayName: 'Claude Sonnet 5.5',
        thinkingLevel: 'high',
        stepStatus: 'done',
        isCompactionStep: true,
        turnIndex: 1,
        inputTokens: 15000,
        cacheReadTokens: 150000,
        outputTokens: 800,
        thinkingTokens: 0,
        responseTokens: 800,
        estimatedContextTokens: 165000,
        efficiencyTelemetryVersion: 1,
      },
      {
        createdAtMs: tLong + 120_000,
        modelKey: 'claude-sonnet-5-5',
        modelDisplayName: 'Claude Sonnet 5.5',
        thinkingLevel: 'high',
        stepStatus: 'canceled',
        isTurnStart: true,
        turnIndex: 2,
        inputTokens: 35000,
        cacheReadTokens: 5000,
        outputTokens: 600,
        thinkingTokens: 500,
        responseTokens: 100,
        estimatedContextTokens: 140000,
        cacheBreak: { isBreak: true, cause: 'post_compaction', gapSec: 60, wastedInputTokens: 30000 },
        efficiencyTelemetryVersion: 1,
      },
    ],
  };

  // Conv B: Automatic Handoff Sprint (starts 2 min after Conv A ended in the same workspace, 0 compactions, lean context, clean edits)
  const tHandoff = tLong + 240_000;
  const convHandoff = {
    cascadeId: 'conv-handoff',
    rootConversationId: 'conv-handoff',
    title: 'Implement next step',
    workspaceUri: 'file:///workspace/demo',
    steps: [1, 2, 3].map((turn) => ({
      createdAtMs: tHandoff + turn * 20_000,
      modelKey: 'claude-sonnet-5-5',
      modelDisplayName: 'Claude Sonnet 5.5',
      thinkingLevel: 'low',
      stepStatus: 'done',
      isTurnStart: true,
      turnIndex: turn,
      inputTokens: 800,
      cacheReadTokens: 24200,
      outputTokens: 900,
      thinkingTokens: 100,
      responseTokens: 800,
      estimatedContextTokens: 25000,
      maxContextBudgetTokens: 256000,
      toolProfile: { total: 2, edit: 2, read: 0, exec: 0, delegate: 0, mcp: 0, failed: 0 },
      efficiencyTelemetryVersion: 1,
    })),
  };

  // Conv C: Orchestrator plan->exec pairing at now - 1h (leaves idle gap hours between now-5h and now-1h)
  const tOrch = nowMs - 3600 * 1000;
  const convOrch = {
    cascadeId: 'conv-orch',
    rootConversationId: 'conv-orch',
    title: 'Orchestrator Flow',
    workspaceUri: 'file:///workspace/other',
    steps: [1, 2, 3].map((turn) => ({
      createdAtMs: tOrch + turn * 15_000,
      modelKey: 'gemini-4-neon',
      modelDisplayName: 'Gemini 4 Neon',
      thinkingLevel: 'medium',
      stepStatus: 'done',
      isTurnStart: true,
      turnIndex: turn,
      orchestratorRole: 'orchestrator',
      orchestratorMeta: {
        role: 'orchestrator',
        planModel: 'gemini-4-neon',
        execModel: 'gemini-4-hydrogen',
      },
      inputTokens: 1000,
      cacheReadTokens: 29000,
      outputTokens: 800,
      thinkingTokens: 150,
      responseTokens: 650,
      estimatedContextTokens: 30000,
      toolProfile: { total: 2, edit: 1, read: 1, exec: 0, delegate: 0, mcp: 0, failed: 0 },
      efficiencyTelemetryVersion: 1,
    })),
  };

  const result = computeQuotaEfficiency({
    conversations: [convLong, convHandoff, convOrch],
    resolveStepModel,
    rateMap,
    ledgerEntries: [],
    range: '24h',
    nowMs,
  });

  // Summary sanity
  assert.equal(result.range, '24h');
  assert.ok(result.summary.score >= 0 && result.summary.score <= 100);
  assert.equal(result.summary.quotaBasis, '5h_calibrated');
  assert.equal(result.summary.isWeeklyOnlyPool, false);
  assert.ok(result.summary.baselineMedianYield > 0);
  assert.ok(result.summary.dominantStrategy);

  // Idle trend slots must stay null (never drop to 0)
  const idleSlots = result.trend.filter((s) => s.calls === 0);
  const activeSlots = result.trend.filter((s) => s.calls > 0);
  assert.ok(idleSlots.length >= 10, 'expected multiple idle hours in 24h window');
  assert.ok(idleSlots.every((s) => s.score === null && s.turnsPer1Pct5h === null && s.wastePct === null));
  assert.ok(activeSlots.length >= 2);
  assert.ok(activeSlots.every((s) => typeof s.score === 'number' && s.score >= 0 && s.score <= 100));

  // Hygiene cohorts: Handoff Sprint must be auto-detected and outscore Long Compacted
  const byHygiene = new Map(result.cohorts.byHygiene.map((c) => [c.key, c]));
  assert.ok(byHygiene.has('handoff_sprint'), 'auto handoff sprint must be detected');
  assert.ok(byHygiene.has('long_compacted'), 'long compacted must be detected');
  assert.ok(
    byHygiene.get('handoff_sprint').score > byHygiene.get('long_compacted').score + 15,
    `expected handoff_sprint (${byHygiene.get('handoff_sprint').score}) >> long_compacted (${byHygiene.get('long_compacted').score})`
  );
  assert.equal(byHygiene.get('handoff_sprint').lowSample, false);
  assert.equal(byHygiene.get('long_compacted').lowSample, true); // only 2 turns

  // Thinking cohorts: low outscores high (high had aborts, compactions, deep context, 3%/$ rate)
  const byThinking = new Map(result.cohorts.byThinking.map((c) => [c.key, c]));
  assert.ok(byThinking.get('low').score > byThinking.get('high').score);
  assert.ok(byThinking.get('high').subScores.clean < byThinking.get('low').subScores.clean);

  // Mode cohorts: orchestrator detected + combo label includes plan -> exec pairing
  const byMode = new Map(result.cohorts.byMode.map((c) => [c.key, c]));
  assert.ok(byMode.has('orchestrator'));
  assert.ok(byMode.has('single'));
  assert.ok(
    result.cohorts.byCombo.some((c) => c.label.includes('Gemini 4 Neon → Gemini 4 Hydrogen')),
    'expected orchestrator plan->exec pairing in byCombo'
  );

  // Model cohorts present
  assert.ok(result.cohorts.byModel.some((c) => c.key === 'Claude Sonnet 5.5'));
  assert.ok(result.cohorts.byModel.some((c) => c.key === 'Gemini 4 Neon'));

  // Trend delta: later hour (clean orchestrator) outscores earlier hour (mixed long + handoff)
  assert.equal(typeof result.summary.trendDelta, 'number');

  // Window helper sanity
  const winCustom = resolveEfficiencyTimeWindow({
    range: 'custom',
    customStartMs: nowMs - 48 * 3600 * 1000,
    customEndMs: nowMs - 12 * 3600 * 1000,
    nowMs,
  });
  assert.equal(winCustom.key, 'custom');
  assert.equal(winCustom.startMs, nowMs - 48 * 3600 * 1000);
  assert.equal(winCustom.endMs, nowMs - 12 * 3600 * 1000);

  // Account scoping parity with usage-aggregator: calendar ranges (today/24h/7d/all)
  // include all local steps regardless of signed-in accountScope, while `cycle` stays account-scoped.
  const otherAcctConv = {
    ...convHandoff,
    cascadeId: 'conv-other-acct',
    rootConversationId: 'conv-other-acct',
    accountName: 'other@example.com',
    steps: convHandoff.steps.map((s) => ({ ...s, accountName: 'other@example.com' })),
  };
  const todayOtherAcct = computeQuotaEfficiency({
    conversations: [otherAcctConv],
    range: '24h',
    nowMs,
    accountScope: 'signed-in@example.com',
  });
  assert.equal(todayOtherAcct.summary.calls, 3, 'calendar ranges should include cross-account local steps');
  const cycleOtherAcct = computeQuotaEfficiency({
    conversations: [otherAcctConv],
    range: 'cycle',
    nowMs,
    accountScope: 'signed-in@example.com',
  });
  assert.equal(cycleOtherAcct.summary.calls, 0, 'cycle range should remain scoped to active account');
});

test('api-actions: GET /api/efficiency dispatches cleanly, returns schema, and memoizes fast repeat calls', async () => {
  const t0 = performance.now();
  const res1 = await dispatchBridgeApiRequest('/api/efficiency', 'GET', { range: '7d' });
  const dt1 = performance.now() - t0;
  assert.equal(res1.status, 200);
  const body1 = JSON.parse(res1.body);
  assert.equal(body1.range, '7d');
  assert.ok(body1.summary && typeof body1.summary === 'object');
  assert.ok(Array.isArray(body1.trend));
  assert.ok(body1.cohorts && Array.isArray(body1.cohorts.byModel));
  assert.ok(Array.isArray(body1.cohorts.byThinking));
  assert.ok(Array.isArray(body1.cohorts.byMode));
  assert.ok(Array.isArray(body1.cohorts.byHygiene));
  assert.ok(Array.isArray(body1.cohorts.byCombo));

  const t1 = performance.now();
  const res2 = await dispatchBridgeApiRequest('/api/efficiency', 'GET', { range: '7d' });
  const dt2 = performance.now() - t1;
  assert.equal(res2.status, 200);
  assert.equal(res2.body, res1.body, 'memoized repeat call should return identical payload');
  assert.ok(dt1 < 5000, `cold /api/efficiency took ${dt1.toFixed(1)}ms`);
  assert.ok(dt2 < 50, `memoized /api/efficiency took ${dt2.toFixed(1)}ms`);

  // Hot-reload fallback routes (/api/telemetry?scope=efficiency & POST /api/settings __efficiencyAction)
  const resTel = await dispatchBridgeApiRequest('/api/telemetry', 'GET', {
    scope: 'efficiency',
    range: '7d',
  });
  assert.equal(resTel.status, 200);
  assert.equal(resTel.body, res1.body, 'GET /api/telemetry?scope=efficiency should match /api/efficiency');

  const resSettings = await dispatchBridgeApiRequest('/api/settings', 'POST', {
    __efficiencyAction: 'get',
    payload: { range: '7d' },
  });
  assert.equal(resSettings.status, 200);
  assert.equal(resSettings.body, res1.body, 'POST /api/settings __efficiencyAction should match /api/efficiency');
});

test('ConsumptionView UI: Efficiency single-line chart, lens & basis pills, 4-segment waste bar, and Strategies breakdown tab', async (t) => {
  const { createMockDom } = await import('./mock-dom.mjs');
  const { i18nStore, setI18nLanguage } = await import('../src/i18n/index.js');
  const { telemetryStore } = await import('../src/store/telemetryStore.js');
  const {
    setConsumptionTrendMode,
    setEfficiencyLens,
    setStrategyGroupBy,
    uiStore,
  } = await import('../src/store/uiStore.js');
  const { ConsumptionView } = await import('../src/views/ConsumptionView.js');

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLocale = i18nStore.getState().locale;
  const prevActiveView = uiStore.getState().activeView;
  const prevTrendMode = uiStore.getState().consumptionTrendMode;
  const prevLens = uiStore.getState().efficiencyLens;
  const prevGroup = uiStore.getState().strategyGroupBy;

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
  };
  setI18nLanguage('en-US');

  let view = null;
  t.after(() => {
    view?.destroy?.();
    setConsumptionTrendMode(prevTrendMode);
    setEfficiencyLens(prevLens);
    setStrategyGroupBy(prevGroup);
    uiStore.setState({ activeView: prevActiveView }, { sync: true });
    telemetryStore.setState(
      { efficiencyData: null, efficiencyLoading: false, efficiencyRangeKey: '' },
      { sync: true }
    );
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const mockEffPayload = {
    range: '7d',
    startMs: Date.now() - 7 * 86400 * 1000,
    endMs: Date.now(),
    summary: {
      calls: 42,
      turns: 18,
      sessions: 4,
      score: 74,
      trendDelta: 8,
      subScores: { yield: 72, cache: 84, hygiene: 68, clean: 76 },
      quotaPct: 6.4,
      quotaBasis: '5h_observed',
      isWeeklyOnlyPool: false,
      turnsPer1Pct5h: 2.81,
      pct5hPerTurn: 0.36,
      wastePct: 16.5,
      cacheHitPct: 88.2,
      avgContextTokens: 48_000,
      abortErrorPct: 2.4,
      wasteBreakdown: {
        productivePct: 83.5,
        cachePct: 6.5,
        contextPct: 7.0,
        abortErrPct: 3.0,
      },
    },
    trend: [
      {
        index: 0,
        startMs: 1_700_000_000_000,
        endMs: 1_700_003_600_000,
        label: '10:00',
        fullLabel: 'Dec 1 10:00',
        calls: 10,
        turns: 5,
        score: 68,
        turnsPer1Pct5h: 2.4,
        wastePct: 18,
        quotaPct: 2.0,
        quotaBasis: '5h_observed',
        subScores: { yield: 65, cache: 82, hygiene: 64, clean: 70 },
        cacheHitPct: 86,
        avgContextTokens: 42_000,
        dominantStrategy: { label: 'Claude Sonnet 5.5 · Med · Single' },
        topWasteCause: { key: 'cache_break_idle_ttl', pct: 8.5 },
      },
      {
        index: 1,
        startMs: 1_700_003_600_000,
        endMs: 1_700_007_200_000,
        label: '11:00',
        fullLabel: 'Dec 1 11:00',
        calls: 12,
        turns: 6,
        score: 72,
        turnsPer1Pct5h: 2.7,
        wastePct: 15,
        quotaPct: 2.2,
        quotaBasis: '5h_observed',
        subScores: { yield: 70, cache: 86, hygiene: 66, clean: 74 },
        cacheHitPct: 89,
        avgContextTokens: 46_000,
      },
      {
        index: 2,
        startMs: 1_700_007_200_000,
        endMs: 1_700_010_800_000,
        label: '12:00',
        fullLabel: 'Dec 1 12:00',
        calls: 0,
        turns: 0,
        score: null,
        turnsPer1Pct5h: null,
        wastePct: null,
        quotaPct: 0,
      },
      {
        index: 3,
        startMs: 1_700_010_800_000,
        endMs: 1_700_014_400_000,
        label: '13:00',
        fullLabel: 'Dec 1 13:00',
        calls: 20,
        turns: 7,
        score: 81,
        turnsPer1Pct5h: 3.2,
        wastePct: 12,
        quotaPct: 2.2,
        quotaBasis: '5h_observed',
        subScores: { yield: 80, cache: 90, hygiene: 78, clean: 82 },
        cacheHitPct: 91,
        avgContextTokens: 38_000,
      },
    ],
    cohorts: {
      byModel: [
        {
          key: 'Gemini 4 Hydrogen',
          label: 'Gemini 4 Hydrogen',
          calls: 20,
          turns: 10,
          score: 82,
          quotaPct: 2.1,
          pct5hPerTurn: 0.21,
          quotaBasis: '5h_observed',
          isWeeklyOnlyPool: false,
          cacheHitPct: 91.5,
          avgContextTokens: 36_000,
          abortErrorPct: 0,
          lowSample: false,
          topWasteCause: null,
        },
        {
          key: 'Claude Opus 5.5',
          label: 'Claude Opus 5.5',
          calls: 4,
          turns: 2,
          score: 48,
          quotaPct: 1.8,
          pct5hPerTurn: 0.9,
          quotaBasis: '5h_observed',
          isWeeklyOnlyPool: false,
          cacheHitPct: 62.0,
          avgContextTokens: 92_000,
          abortErrorPct: 12.5,
          lowSample: true,
          topWasteCause: { key: 'deep_context', pct: 24.0 },
        },
      ],
      byThinking: [
        {
          key: 'medium',
          label: 'Medium',
          calls: 24,
          turns: 12,
          score: 77,
          quotaPct: 3.2,
          pct5hPerTurn: 0.27,
          quotaBasis: '5h_observed',
          isWeeklyOnlyPool: false,
          cacheHitPct: 89,
          avgContextTokens: 44_000,
          abortErrorPct: 0,
          lowSample: false,
        },
      ],
      byMode: [],
      byHygiene: [],
      byCombo: [],
    },
  };

  uiStore.setState(
    {
      activeView: 'consumption',
      consumptionTrendMode: 'efficiency',
      efficiencyLens: 'score',
      strategyGroupBy: 'model',
    },
    { sync: true }
  );
  telemetryStore.setState(
    {
      selectedTimeRange: '7d',
      efficiencyData: mockEffPayload,
      efficiencyLoading: false,
      efficiencyRangeKey: '7d',
      telemetry: {
        usageRevision: 'rev-1',
        settings: {},
        consumption: {
          range: '7d',
          totalTokens: 500_000,
          inputTokens: 100_000,
          cacheReadTokens: 380_000,
          outputTokens: 20_000,
          thinkingTokens: 5_000,
          responseTokens: 15_000,
          calls: 42,
          costUsd: 2.5,
          cacheHitPct: 79.2,
          savedCostUsd: 4.1,
          modelsBreakdown: [],
          topConversations: [],
          topWorkspaces: [],
          trendSeries: [],
          sourcesBreakdown: [],
          monthlyYear: 2026,
          monthlySeries: [],
        },
        modelBreakdown: [],
      },
    },
    { sync: true }
  );

  view = ConsumptionView();
  document.body.appendChild(view.el);

  // Efficiency chart visible with solid spline, dashed gap across idle slot, 50 baseline, basis pill, and waste bar
  const effChart = view.el.querySelector('.eff-chart-wrap');
  assert.ok(effChart && !effChart.hasAttribute('hidden'), 'Efficiency chart should be visible');
  assert.ok(effChart.classList.contains('is-lens-score'));
  assert.ok(effChart.querySelector('.eff-line-solid').getAttribute('d').includes('C '), 'solid spline path drawn');
  assert.ok(effChart.querySelector('.eff-line-gap').getAttribute('d').includes('M '), 'dashed gap bridge across idle slot');
  assert.equal(effChart.querySelector('.eff-baseline-line').hasAttribute('hidden'), false, '50 baseline shown in score lens');
  assert.match(view.el.querySelector('.eff-summary-pill').textContent, /Score 74 \(\+8\)/);
  assert.equal(view.el.querySelector('.eff-basis-pill').textContent, '5h Observed');
  assert.equal(view.el.querySelector('.eff-waste-bar').hasAttribute('hidden'), false);

  // Switch lens to yield -> class updates & baseline hides
  setEfficiencyLens('yield');
  await new Promise((r) => queueMicrotask(r));
  assert.ok(effChart.classList.contains('is-lens-yield'));
  assert.equal(effChart.querySelector('.eff-baseline-line').hasAttribute('hidden'), true);

  // Switch breakdown tab to Strategies -> cohort rows render with score pill & low-sample badge
  const rankingPanel = view.el.querySelector('.cons-ranking-panel');
  const tabBtns = rankingPanel.querySelector('.cons-ranking-head > .segmented').querySelectorAll('.seg-btn');
  const stratBtn = Array.from(tabBtns).find((b) => /Strategies/.test(b.textContent));
  assert.ok(stratBtn, 'Strategies tab button present');
  stratBtn.dispatchEvent({ type: 'click', stopPropagation: () => {} });

  const stratRows = view.el.querySelectorAll('.eff-strat-row');
  assert.equal(stratRows.length, 2);
  assert.equal(stratRows[0].querySelector('.cons-row-title-text').textContent, 'Gemini 4 Hydrogen');
  assert.equal(stratRows[0].querySelector('.eff-score-pill').textContent, '82');
  assert.ok(stratRows[0].querySelector('.eff-score-pill').classList.contains('is-good'));
  assert.equal(stratRows[0].querySelector('.eff-low-sample-badge').hasAttribute('hidden'), true);
  assert.equal(stratRows[1].querySelector('.eff-low-sample-badge').hasAttribute('hidden'), false);
  assert.match(stratRows[1].querySelector('.eff-strat-waste').textContent, /Deep context 24%/);

  // Switch strategy grouping to Thinking -> updates cohort rows
  setStrategyGroupBy('thinking');
  await new Promise((r) => queueMicrotask(r));
  const thinkingRows = view.el.querySelectorAll('.eff-strat-row');
  assert.equal(thinkingRows.length, 1);
  assert.equal(thinkingRows[0].querySelector('.cons-row-title-text').textContent, 'Medium');
});

test('computeQuotaEfficiency: conversationIds mode compares per-conversation turns with global baseline, subagent rollup, and catalog', () => {
  const nowMs = Date.parse('2026-12-01T14:00:00Z');
  const makeStep = (createdAtMs, overrides = {}) => ({
    createdAtMs,
    modelKey: 'claude-sonnet-5-5',
    modelDisplayName: 'Claude Sonnet 5.5',
    thinkingLevel: 'medium',
    stepStatus: 'done',
    inputTokens: 1200,
    cacheReadTokens: 28000,
    outputTokens: 600,
    responseTokens: 600,
    estimatedContextTokens: 32000,
    maxContextBudgetTokens: 200000,
    toolProfile: { total: 2, edit: 1, read: 1, exec: 0, delegate: 0, mcp: 0, failed: 0 },
    isTurnStart: true,
    isCleanTurnEnd: true,
    efficiencyTelemetryVersion: 1,
    ...overrides,
  });

  const convAlpha = {
    cascadeId: '11111111-1111-4111-8111-111111111111',
    rootConversationId: '11111111-1111-4111-8111-111111111111',
    title: 'Alpha Refactor',
    workspaceUri: 'file:///workspace/alpha',
    steps: [
      makeStep(nowMs - 3600_000),
      makeStep(nowMs - 3540_000),
      // 40-minute gap before turn 3
      makeStep(nowMs - 1140_000),
    ],
  };

  const convBeta = {
    cascadeId: '22222222-2222-4222-8222-222222222222',
    rootConversationId: '22222222-2222-4222-8222-222222222222',
    title: 'Beta Orchestrator',
    workspaceUri: 'file:///workspace/beta',
    steps: [
      makeStep(nowMs - 2400_000, { toolProfile: { total: 1, edit: 0, read: 0, exec: 0, delegate: 1, mcp: 0, failed: 0 } }),
      makeStep(nowMs - 2340_000),
    ],
  };

  const convBetaChild = {
    cascadeId: '33333333-3333-4333-8333-333333333333',
    rootConversationId: '22222222-2222-4222-8222-222222222222',
    title: 'Beta Subagent',
    workspaceUri: 'file:///workspace/beta',
    steps: [
      makeStep(nowMs - 2300_000),
    ],
  };

  // Older conversation (> 10 days ago) should still retain turns when explicitly requested
  const convOld = {
    cascadeId: '44444444-4444-4444-8444-444444444444',
    rootConversationId: '44444444-4444-4444-8444-444444444444',
    title: 'Historic Bugfix',
    workspaceUri: 'file:///workspace/legacy',
    steps: [
      makeStep(nowMs - 12 * 86400_000),
      makeStep(nowMs - 12 * 86400_000 + 60_000),
    ],
  };

  const conversations = [convAlpha, convBeta, convBetaChild, convOld];
  const baselineGlobal = computeQuotaEfficiency({
    conversations,
    range: '30d',
    nowMs,
  });
  const cmp = computeQuotaEfficiency({
    conversations,
    conversationIds: [convAlpha.cascadeId, convBeta.cascadeId, convOld.cascadeId],
    includeCatalog: true,
    nowMs,
  });

  assert.equal(cmp.range, 'conversations');
  assert.equal(cmp.baselineMedianYield, baselineGlobal.baselineMedianYield);
  assert.equal(cmp.series.length, 3);

  const alphaSeries = cmp.series.find((s) => s.cascadeId === convAlpha.cascadeId);
  const betaSeries = cmp.series.find((s) => s.cascadeId === convBeta.cascadeId);
  const oldSeries = cmp.series.find((s) => s.cascadeId === convOld.cascadeId);

  assert.equal(alphaSeries.title, 'Alpha Refactor');
  assert.equal(alphaSeries.workspaceName, 'alpha');
  assert.equal(alphaSeries.turns.length, 3);
  assert.equal(alphaSeries.turns[0].turn, 1);
  assert.ok(alphaSeries.turns[2].minuteOffset > alphaSeries.turns[1].minuteOffset + 25);

  assert.equal(betaSeries.summary.calls, 3, 'subagent child calls must roll up under rootConversationId');
  assert.equal(betaSeries.turns.length, 3);
  assert.equal(oldSeries.turns.length, 2, 'historical requested conversation should keep its turns');

  assert.ok(Array.isArray(cmp.availableConversations));
  assert.ok(cmp.availableConversations.some((c) => c.cascadeId === convAlpha.cascadeId));
  assert.ok(cmp.availableConversations.some((c) => c.cascadeId === convBeta.cascadeId));
});

test('api-actions: /api/efficiency isolates memoKey across conversationIds & includeCatalog', async () => {
  const resOne = await dispatchBridgeApiRequest('/api/efficiency', 'GET', {
    conversationIds: '11111111-1111-4111-8111-111111111111',
    includeCatalog: '1',
  });
  assert.equal(resOne.status, 200);
  const bodyOne = JSON.parse(resOne.body);
  assert.equal(bodyOne.range, 'conversations');
  assert.equal(bodyOne.series.length, 1);
  assert.equal(bodyOne.series[0].cascadeId, '11111111-1111-4111-8111-111111111111');
  assert.ok(Array.isArray(bodyOne.availableConversations));

  const resTwo = await dispatchBridgeApiRequest('/api/efficiency', 'GET', {
    conversationIds: '11111111-1111-4111-8111-111111111111,22222222-2222-4222-8222-222222222222',
    includeCatalog: '1',
  });
  assert.equal(resTwo.status, 200);
  const bodyTwo = JSON.parse(resTwo.body);
  assert.equal(bodyTwo.series.length, 2);
  assert.notEqual(resTwo.body, resOne.body, 'memoKey must isolate different conversationIds lists');

  const resSettings = await dispatchBridgeApiRequest('/api/settings', 'POST', {
    __efficiencyAction: 'get',
    payload: {
      conversationIds: ['11111111-1111-4111-8111-111111111111'],
      includeCatalog: true,
    },
  });
  assert.equal(resSettings.status, 200);
  assert.equal(resSettings.body, resOne.body);
});

test('ConversationEfficiencyView + MultiEfficiencyChart UI: multi-series curves, lens/axis toggles, item toggles, and breakdown cards', async (t) => {
  const { createMockDom } = await import('./mock-dom.mjs');
  const { i18nStore, setI18nLanguage } = await import('../src/i18n/index.js');
  const { telemetryStore } = await import('../src/store/telemetryStore.js');
  const {
    addEfficiencyCompareConversation,
    clearEfficiencyCompareConversations,
    setEfficiencyAlign,
    setEfficiencyLens,
    toggleEfficiencyCompareConversation,
    uiStore,
  } = await import('../src/store/uiStore.js');
  const { ConversationEfficiencyView } = await import('../src/views/ConversationEfficiencyView.js');

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLens = uiStore.getState().efficiencyLens;
  const prevAlign = uiStore.getState().efficiencyAlign;
  const prevLocale = i18nStore.getState().locale;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener() {},
    removeEventListener() {},
  };
  setI18nLanguage('en-US');

  let view = null;
  let backCalls = 0;
  t.after(() => {
    view?.destroy?.();
    clearEfficiencyCompareConversations();
    setEfficiencyLens(prevLens);
    setEfficiencyAlign(prevAlign);
    telemetryStore.setState(
      { efficiencyCompareData: null, efficiencyCompareLoading: false, efficiencyCompareError: '', efficiencyCompareKey: '' },
      { sync: true }
    );
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  clearEfficiencyCompareConversations();
  addEfficiencyCompareConversation({ id: 'conv-alpha', title: 'Alpha Chat', workspaceName: 'Repo A' });
  addEfficiencyCompareConversation({ id: 'conv-beta', title: 'Beta Chat', workspaceName: 'Repo B' });
  setEfficiencyLens('score');
  setEfficiencyAlign('turn');

  telemetryStore.setState(
    {
      efficiencyCompareKey: 'conv-alpha,conv-beta',
      efficiencyCompareLoading: false,
      efficiencyCompareError: '',
      efficiencyCompareData: {
        range: 'conversations',
        baselineMedianYield: 2.2,
        availableConversations: [
          { cascadeId: 'conv-alpha', title: 'Alpha Chat', workspaceName: 'Repo A', score: 84, quotaPct: 1.8, calls: 6 },
          { cascadeId: 'conv-beta', title: 'Beta Chat', workspaceName: 'Repo B', score: 62, quotaPct: 2.4, calls: 4 },
          { cascadeId: 'conv-gamma', title: 'Gamma Chat', workspaceName: 'Repo C', score: 78, quotaPct: 1.1, calls: 3 },
        ],
        series: [
          {
            cascadeId: 'conv-alpha',
            title: 'Alpha Chat',
            workspaceName: 'Repo A',
            summary: {
              calls: 6,
              turns: 3,
              score: 84,
              turnsPer1Pct5h: 3.1,
              wastePct: 11.2,
              cacheHitPct: 91.5,
              avgContextTokens: 32000,
              quotaPct: 1.8,
              quotaBasis: '5h_observed',
              subScores: { yield: 88, cache: 92, hygiene: 78, clean: 86 },
              wasteBreakdown: { productivePct: 88.8, cachePct: 4.0, contextPct: 5.2, abortErrPct: 2.0 },
            },
            turns: [
              { turn: 1, createdAtMs: 1_700_000_000_000, minuteOffset: 0, timeLabel: '10:00', calls: 2, score: 80, turnsPer1Pct5h: 2.9, wastePct: 12, cacheHitPct: 90, contextTokens: 28000, quotaPct: 0.5, subScores: { yield: 82, cache: 90, hygiene: 75, clean: 85 } },
              { turn: 2, createdAtMs: 1_700_000_120_000, minuteOffset: 2, timeLabel: '10:02', calls: 2, score: 86, turnsPer1Pct5h: 3.2, wastePct: 10, cacheHitPct: 92, contextTokens: 31000, quotaPct: 0.6, subScores: { yield: 88, cache: 92, hygiene: 79, clean: 86 } },
              { turn: 3, createdAtMs: 1_700_002_520_000, minuteOffset: 42, timeLabel: '10:42', calls: 2, score: 85, turnsPer1Pct5h: 3.1, wastePct: 11, cacheHitPct: 92, contextTokens: 36000, quotaPct: 0.7, subScores: { yield: 86, cache: 93, hygiene: 80, clean: 87 } },
            ],
          },
          {
            cascadeId: 'conv-beta',
            title: 'Beta Chat',
            workspaceName: 'Repo B',
            summary: {
              calls: 4,
              turns: 2,
              score: 62,
              turnsPer1Pct5h: 1.8,
              wastePct: 21.5,
              cacheHitPct: 79.0,
              avgContextTokens: 64000,
              quotaPct: 2.4,
              quotaBasis: '5h_observed',
              subScores: { yield: 58, cache: 74, hygiene: 60, clean: 66 },
              wasteBreakdown: { productivePct: 78.5, cachePct: 8.5, contextPct: 10.0, abortErrPct: 3.0 },
            },
            turns: [
              { turn: 1, createdAtMs: 1_700_000_060_000, minuteOffset: 0, timeLabel: '10:01', calls: 2, score: 65, turnsPer1Pct5h: 1.9, wastePct: 20, cacheHitPct: 80, contextTokens: 58000, quotaPct: 1.1, subScores: { yield: 60, cache: 76, hygiene: 62, clean: 68 } },
              { turn: 2, createdAtMs: 1_700_000_240_000, minuteOffset: 3, timeLabel: '10:04', calls: 2, score: 59, turnsPer1Pct5h: 1.7, wastePct: 23, cacheHitPct: 78, contextTokens: 70000, quotaPct: 1.3, subScores: { yield: 56, cache: 72, hygiene: 58, clean: 64 } },
            ],
          },
        ],
      },
    },
    { sync: true }
  );

  view = ConversationEfficiencyView({
    showBackButton: true,
    onBack: () => {
      backCalls += 1;
    },
  });
  document.body.appendChild(view.el);

  // Two compared chips, two SVG series strokes, score baseline, and two breakdown cards
  assert.equal(view.el.querySelectorAll('.eff-cmp-chip-row').length, 2);
  assert.equal(view.el.querySelectorAll('.eff-multi-stroke').length, 2);
  assert.equal(view.el.querySelectorAll('.eff-cmp-card').length, 2);
  assert.ok(view.el.querySelector('.eff-baseline-line'), '30d median baseline renders in score lens');

  // Switching to timeline axis splits Alpha across >25m idle gap with dashed bridge
  setEfficiencyAlign('timeline');
  await new Promise((r) => queueMicrotask(r));
  assert.equal(view.el.querySelectorAll('[stroke-dasharray="4 4"]').length, 1);

  // Switching lens to yield hides score baseline
  setEfficiencyLens('yield');
  await new Promise((r) => queueMicrotask(r));
  assert.equal(view.el.querySelector('.eff-baseline-line'), null);

  // Toggling off one conversation keeps chip visible but hides its curve and breakdown card
  toggleEfficiencyCompareConversation('conv-beta', false);
  await new Promise((r) => queueMicrotask(r));
  assert.equal(view.el.querySelectorAll('.eff-cmp-chip-row').length, 2);
  assert.equal(view.el.querySelectorAll('.eff-multi-stroke').length, 1);
  assert.equal(view.el.querySelectorAll('.eff-cmp-card').length, 1);

  // Clicking back invokes onBack callback
  const backBtn = view.el.querySelector('.eff-cmp-back-btn');
  assert.ok(backBtn && !backBtn.hasAttribute('hidden'));
  backBtn.dispatchEvent({ type: 'click', stopPropagation: () => {} });
  assert.equal(backCalls, 1);
});

test('sidecar.json registers dedicated /efficiency right-sidebar view & sidecar efficiency message bridge syncs bidirectionally', async (t) => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { dirname, resolve } = await import('node:path');
  const {
    installSidecarEfficiencyCompareMessageBridge,
    postEfficiencyCompareOpenRequest,
  } = await import('../src/core/appearance.js');
  const {
    clearEfficiencyCompareConversations,
    removeEfficiencyCompareConversation,
    setEfficiencyCompareItems,
    toggleEfficiencyCompareConversation,
    uiStore,
  } = await import('../src/store/uiStore.js');

  const panelDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const manifest = JSON.parse(readFileSync(resolve(panelDir, 'sidecar.json'), 'utf8'));
  const effView = (manifest.ui_config?.views || []).find((v) => v.path === '/efficiency');
  assert.ok(effView, 'sidecar.json must declare /efficiency view');
  assert.equal(effView.entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
  assert.equal(effView.title, 'Usage Efficiency');

  const prevWin = globalThis.window;
  const parentMessages = [];
  const winListeners = new Map();
  const mockParent = {
    postMessage(payload, origin) {
      parentMessages.push({ payload, origin });
    },
  };
  globalThis.window = {
    parent: mockParent,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
  };

  let stopBridge = null;
  t.after(() => {
    stopBridge?.();
    clearEfficiencyCompareConversations();
    globalThis.window = prevWin;
  });

  clearEfficiencyCompareConversations();
  stopBridge = installSidecarEfficiencyCompareMessageBridge({
    view: 'efficiency',
    getItems: () => uiStore.getState().efficiencyCompareItems || [],
    subscribeItems: (cb) =>
      uiStore.subscribe((st) => st.efficiencyCompareItems, (items) => cb(items), {
        immediate: false,
      }),
    onCommand: ({ items }) => setEfficiencyCompareItems(items, { persist: false }),
  });

  // Boot emits ready announcement to parent
  assert.equal(parentMessages.length, 1);
  assert.equal(parentMessages[0].payload.type, 'ag-usage-monitor:efficiency-ready');
  assert.equal(parentMessages[0].payload.view, 'efficiency');

  const dispatchHostMsg = (ev) => {
    for (const fn of [...(winListeners.get('message') || [])]) fn(ev);
  };

  // Untrusted origin is ignored
  dispatchHostMsg({
    source: mockParent,
    origin: 'https://evil.example.com',
    data: {
      type: 'ag-usage:efficiency-compare-command',
      action: 'open',
      items: [{ id: 'conv-bad', title: 'Bad', enabled: true, color: '#10b981' }],
    },
  });
  assert.equal(uiStore.getState().efficiencyCompareItems.length, 0);

  // Trusted local/Electron host origin applies items, sends ack, and does not echo sync
  dispatchHostMsg({
    source: mockParent,
    origin: 'http://127.0.0.1:45929',
    data: {
      type: 'ag-usage:efficiency-compare-command',
      action: 'open',
      activeId: 'conv-one',
      items: [
        { id: 'conv-one', title: 'Conv One', enabled: true, color: '#10b981' },
        { id: 'conv-two', title: 'Conv Two', enabled: true, color: '#3b82f6' },
      ],
    },
  });
  await new Promise((r) => queueMicrotask(r));
  assert.equal(uiStore.getState().efficiencyCompareItems.length, 2);
  assert.equal(parentMessages.length, 2, 'Should send ack without echoing sync back to host');
  assert.equal(parentMessages[1].payload.type, 'ag-usage:efficiency-compare-ack');
  assert.equal(parentMessages[1].payload.view, 'efficiency');
  assert.equal(parentMessages[1].payload.count, 2);

  // Local user toggle / removal pushes reverse sync to parent
  toggleEfficiencyCompareConversation('conv-two', false);
  await new Promise((r) => queueMicrotask(r));
  assert.equal(parentMessages.at(-1).payload.type, 'ag-usage:efficiency-compare-sync');
  assert.equal(parentMessages.at(-1).payload.items.find((i) => i.id === 'conv-two').enabled, false);

  removeEfficiencyCompareConversation('conv-one');
  await new Promise((r) => queueMicrotask(r));
  assert.equal(parentMessages.at(-1).payload.type, 'ag-usage:efficiency-compare-sync');
  assert.equal(parentMessages.at(-1).payload.items.length, 1);

  // Open request helper posts to window.parent
  assert.equal(
    postEfficiencyCompareOpenRequest({
      activeId: 'conv-two',
      items: uiStore.getState().efficiencyCompareItems,
    }),
    true
  );
  assert.equal(parentMessages.at(-1).payload.type, 'ag-usage:efficiency-compare-open-request');
  assert.equal(parentMessages.at(-1).payload.activeId, 'conv-two');

  // Removing the last remaining item emits sync with autoClose: true
  removeEfficiencyCompareConversation('conv-two');
  await new Promise((r) => queueMicrotask(r));
  assert.equal(parentMessages.at(-1).payload.type, 'ag-usage:efficiency-compare-sync');
  assert.equal(parentMessages.at(-1).payload.items.length, 0);
  assert.equal(parentMessages.at(-1).payload.autoClose, true);
});

test('computeQuotaEfficiency: whole-project efficiency over time (day/hour/session/turn, subagents, basename match, catalog)', () => {
  const nowMs = Date.UTC(2026, 11, 4, 15, 0, 0);
  const dayMs = 24 * 3600 * 1000;
  const makeStep = (tMs, turnIndex, overrides = {}) => ({
    createdAtMs: tMs,
    modelKey: 'claude-sonnet-5-5',
    modelDisplayName: 'Claude Sonnet 5.5',
    thinkingLevel: 'medium',
    stepStatus: 'done',
    isTurnStart: true,
    turnIndex,
    inputTokens: 1500,
    cacheReadTokens: 28000,
    outputTokens: 800,
    thinkingTokens: 150,
    responseTokens: 650,
    estimatedContextTokens: 30000,
    toolProfile: { total: 2, edit: 1, read: 1, exec: 0, delegate: 0, mcp: 0, failed: 0 },
    efficiencyTelemetryVersion: 1,
    ...overrides,
  });

  // Project A: 4 conversations across 5 days + 1 subagent -> expects 'day' granularity
  const projAConvs = [
    {
      cascadeId: 'proj-a-c1',
      rootConversationId: 'proj-a-c1',
      title: 'Day 1 Setup',
      workspaceUri: 'file:///home/dev/Usage%20Monitor',
      steps: [makeStep(nowMs - 4 * dayMs, 1), makeStep(nowMs - 4 * dayMs + 60_000, 2)],
    },
    {
      cascadeId: 'proj-a-c1-sub',
      rootConversationId: 'proj-a-c1',
      isSubagent: true,
      title: 'Subagent',
      workspaceUri: 'file:///home/dev/Usage%20Monitor',
      steps: [makeStep(nowMs - 4 * dayMs + 90_000, 1, { inputTokens: 800, cacheReadTokens: 12000 })],
    },
    {
      cascadeId: 'proj-a-c2',
      rootConversationId: 'proj-a-c2',
      title: 'Day 2 Work',
      workspaceUri: 'file:///home/dev/Usage%20Monitor',
      steps: [makeStep(nowMs - 3 * dayMs, 1)],
    },
    {
      cascadeId: 'proj-a-c3',
      rootConversationId: 'proj-a-c3',
      title: 'Day 3 Work',
      workspaceUri: 'file:///home/dev/Usage%20Monitor',
      steps: [makeStep(nowMs - 2 * dayMs, 1)],
    },
    {
      cascadeId: 'proj-a-c4',
      rootConversationId: 'proj-a-c4',
      title: 'Day 5 Finish',
      workspaceUri: 'file:///home/dev/Usage%20Monitor',
      steps: [makeStep(nowMs - 10 * 60_000, 1)],
    },
  ];

  // Project B: 4 distinct hours spanning 8 hours -> expects 'hour' granularity
  const projBConvs = [0, 2, 5, 8].map((hAgo, idx) => ({
    cascadeId: `proj-b-c${idx + 1}`,
    rootConversationId: `proj-b-c${idx + 1}`,
    title: `Hour Session ${idx + 1}`,
    workspaceUri: 'file:///home/dev/HourlyApp',
    steps: [makeStep(nowMs - (8 - hAgo) * 3600 * 1000, 1)],
  }));

  // Project C: 3 short sessions within 40 minutes -> expects 'session' granularity
  const projCConvs = [0, 15, 30].map((mOff, idx) => ({
    cascadeId: `proj-c-c${idx + 1}`,
    rootConversationId: `proj-c-c${idx + 1}`,
    title: `Sprint ${idx + 1}`,
    workspaceUri: 'file:///home/dev/SprintApp',
    steps: [makeStep(nowMs - (45 - mOff) * 60_000, 1)],
  }));

  // Project D: 1 conversation with 3 turns -> expects 'turn' granularity
  const projDConvs = [
    {
      cascadeId: 'proj-d-c1',
      rootConversationId: 'proj-d-c1',
      title: 'Solo Chat',
      workspaceUri: 'file:///home/dev/SoloRepo',
      steps: [
        makeStep(nowMs - 12 * 60_000, 1),
        makeStep(nowMs - 8 * 60_000, 2),
        makeStep(nowMs - 4 * 60_000, 3),
      ],
    },
  ];

  const res = computeQuotaEfficiency({
    conversations: [...projAConvs, ...projBConvs, ...projCConvs, ...projDConvs],
    range: 'all',
    nowMs,
    projectKeys: [
      '/home/dev/usage monitor',
      'Usage Monitor', // basename fallback (e.g., left-sidebar DOM / SSH)
      'HourlyApp',
      'SprintApp',
      'SoloRepo',
    ],
    includeCatalog: true,
  });

  assert.ok(Array.isArray(res.series) && res.series.length === 5);
  assert.ok(Array.isArray(res.availableProjects) && res.availableProjects.length === 4);
  assert.ok(
    res.availableProjects.some((p) => p.workspaceName === 'Usage Monitor' && p.conversationCount === 4),
    'availableProjects catalog should list Usage Monitor with 4 root conversations'
  );

  const sExact = res.series[0];
  const sBasename = res.series[1];
  assert.equal(sExact.kind, 'project');
  assert.equal(sExact.granularity, 'day');
  assert.equal(sExact.found, true);
  assert.equal(sExact.conversationCount, 4);
  assert.equal(sExact.summary.calls, 6, 'Must roll up subagent step into project totals');
  assert.equal(sExact.turns.length, 4, '4 active calendar days');
  assert.ok(sExact.turns.every((pt) => pt.createdAtMs > 0 && pt.bucketGranularity === 'day' && pt.pointLabel.includes('session')));

  assert.equal(sBasename.kind, 'project');
  assert.equal(sBasename.found, true);
  assert.equal(sBasename.conversationCount, 4, 'Basename match should resolve the same project');
  assert.equal(sBasename.summary.calls, sExact.summary.calls);

  const sHour = res.series[2];
  assert.equal(sHour.granularity, 'hour');
  assert.equal(sHour.turns.length, 4);

  const sSession = res.series[3];
  assert.equal(sSession.granularity, 'session');
  assert.equal(sSession.turns.length, 3);
  assert.ok(sSession.turns[0].pointLabel.includes('Sprint 1'));

  const sTurn = res.series[4];
  assert.equal(sTurn.granularity, 'turn');
  assert.equal(sTurn.turns.length, 3);
});

test('api-actions: /api/efficiency supports projectKeys (GET JSON & POST array) with isolated memo keys', async () => {
  const resA = await dispatchBridgeApiRequest('/api/efficiency', 'GET', {
    range: 'all',
    projectKeys: JSON.stringify(['proj-alpha-memo']),
  });
  const resB = await dispatchBridgeApiRequest('/api/efficiency', 'GET', {
    range: 'all',
    projectKeys: JSON.stringify(['proj-beta-memo']),
  });
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  const bodyA = JSON.parse(resA.body);
  const bodyB = JSON.parse(resB.body);
  assert.ok(Array.isArray(bodyA.availableProjects));
  assert.equal(bodyA.series[0]?.id, 'project:proj-alpha-memo');
  assert.equal(bodyA.series[0]?.kind, 'project');
  assert.equal(bodyB.series[0]?.id, 'project:proj-beta-memo');

  const resPost = await dispatchBridgeApiRequest('/api/settings', 'POST', {
    __efficiencyAction: 'get',
    payload: { range: 'all', projectKeys: ['proj-alpha-memo'] },
  });
  assert.equal(resPost.status, 200);
  const bodyPost = JSON.parse(resPost.body);
  assert.equal(bodyPost.series[0]?.id, 'project:proj-alpha-memo');
});

test('ConversationEfficiencyView & MultiEfficiencyChart: project series badge, optgroups, and real-time calendar X-axis', async (t) => {
  const { createMockDom } = await import('./mock-dom.mjs');
  const { i18nStore, setI18nLanguage } = await import('../src/i18n/index.js');
  const { telemetryStore } = await import('../src/store/telemetryStore.js');
  const {
    addEfficiencyCompareProject,
    clearEfficiencyCompareConversations,
    setEfficiencyAlign,
    setEfficiencyLens,
    uiStore,
  } = await import('../src/store/uiStore.js');
  const { ConversationEfficiencyView } = await import('../src/views/ConversationEfficiencyView.js');

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLocale = i18nStore.getState().locale;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
  };
  setI18nLanguage('en-US');

  let view = null;
  t.after(() => {
    view?.destroy?.();
    clearEfficiencyCompareConversations();
    setEfficiencyLens('score');
    setEfficiencyAlign('turn');
    telemetryStore.setState(
      { efficiencyCompareData: null, efficiencyCompareLoading: false, efficiencyCompareError: '', efficiencyCompareKey: '' },
      { sync: true }
    );
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  clearEfficiencyCompareConversations();
  addEfficiencyCompareProject(
    { projectKey: '/workspace/usage monitor', workspaceName: 'Usage Monitor', title: 'Usage Monitor' },
    { activateTab: false }
  );
  // Adding a project to an empty list auto-defaults align to timeline
  assert.equal(uiStore.getState().efficiencyAlign, 'timeline');

  const t1 = Date.UTC(2026, 11, 1, 12, 0, 0);
  const t2 = Date.UTC(2026, 11, 2, 12, 0, 0);
  const t3 = Date.UTC(2026, 11, 4, 12, 0, 0);
  telemetryStore.setState(
    {
      efficiencyCompareLoading: false,
      efficiencyCompareError: '',
      efficiencyCompareKey: '||/workspace/usage monitor',
      efficiencyCompareData: {
        availableProjects: [
          { workspaceKey: '/workspace/usage monitor', workspaceName: 'Usage Monitor', conversationCount: 5 },
          { workspaceKey: '/workspace/other', workspaceName: 'Other Repo', conversationCount: 2 },
        ],
        availableConversations: [
          { cascadeId: 'conv-1', title: 'Chat One', workspaceName: 'Usage Monitor' },
        ],
        series: [
          {
            id: 'project:/workspace/usage monitor',
            cascadeId: 'project:/workspace/usage monitor',
            kind: 'project',
            projectKey: '/workspace/usage monitor',
            workspaceKey: '/workspace/usage monitor',
            workspaceName: 'Usage Monitor',
            title: 'Usage Monitor',
            conversationCount: 5,
            granularity: 'day',
            summary: {
              calls: 24,
              turns: 14,
              turnCount: 14,
              conversationCount: 5,
              score: 79,
              turnsPer1Pct5h: 3.1,
              wastePct: 11.2,
              cacheHitPct: 90.0,
              avgContextTokens: 41000,
              quotaPct: 4.5,
              quotaBasis: '5h_observed',
              subScores: { yield: 78, cache: 90, hygiene: 74, clean: 76 },
              wasteBreakdown: { productivePct: 88.8, cachePct: 4.2, contextPct: 5.0, abortErrPct: 2.0 },
            },
            turns: [
              { turn: 1, createdAtMs: t1, minuteOffset: 0, timeLabel: '12/01', pointLabel: '12/01 · 2 sessions · 5 turns', sessions: 2, turnsInBucket: 5, bucketGranularity: 'day', calls: 8, score: 72, turnsPer1Pct5h: 2.8, wastePct: 14, cacheHitPct: 88, contextTokens: 38000, quotaPct: 1.5 },
              { turn: 2, createdAtMs: t2, minuteOffset: 1440, timeLabel: '12/02', pointLabel: '12/02 · 1 session · 4 turns', sessions: 1, turnsInBucket: 4, bucketGranularity: 'day', calls: 7, score: 80, turnsPer1Pct5h: 3.1, wastePct: 10, cacheHitPct: 90, contextTokens: 40000, quotaPct: 1.4 },
              { turn: 3, createdAtMs: t3, minuteOffset: 4320, timeLabel: '12/04', pointLabel: '12/04 · 2 sessions · 5 turns', sessions: 2, turnsInBucket: 5, bucketGranularity: 'day', calls: 9, score: 85, turnsPer1Pct5h: 3.4, wastePct: 9, cacheHitPct: 92, contextTokens: 44000, quotaPct: 1.6 },
            ],
          },
        ],
      },
    },
    { sync: true }
  );

  view = ConversationEfficiencyView({ deferInitialFetch: true });
  document.body.appendChild(view.el);

  // Chip & breakdown card render Project badge and session metadata
  const chipBadges = view.el.querySelectorAll('.eff-cmp-chip-row .eff-cmp-kind-badge');
  assert.equal(chipBadges.length, 1);
  assert.equal(chipBadges[0].hasAttribute('hidden'), false);
  assert.equal(chipBadges[0].textContent, 'Project');
  const chipMeta = view.el.querySelector('.eff-cmp-chip-meta').textContent;
  assert.ok(chipMeta.includes('5 sessions') && chipMeta.includes('14 turns'));

  const cardBadges = view.el.querySelectorAll('.eff-cmp-card .eff-cmp-kind-badge');
  assert.equal(cardBadges.length, 1);
  assert.equal(cardBadges[0].hasAttribute('hidden'), false);

  // Catalog dropdown has Projects & Conversations optgroups
  const optgroups = view.el.querySelectorAll('.eff-cmp-add-select optgroup');
  assert.deepEqual(optgroups.map((g) => g.getAttribute('label')), ['Projects', 'Conversations']);

  // Calendar timeline X-axis labels show dates (not relative +Nm)
  const axisLabelsTimeline = view.el.querySelectorAll('.eff-axis-label').map((n) => n.textContent);
  assert.ok(axisLabelsTimeline.some((txt) => /^\d{1,2}\/\d{2}/.test(txt)), `Expected calendar dates in X-axis: ${axisLabelsTimeline.join(', ')}`);
  assert.ok(!axisLabelsTimeline.some((txt) => /^\+\d+m$/.test(txt)), 'Project timeline must not show +Nm');

  // Sequential alignment for bucketed project uses bucket timeLabel instead of T1..TN
  setEfficiencyAlign('turn');
  await new Promise((r) => queueMicrotask(r));
  const axisLabelsTurn = view.el.querySelectorAll('.eff-axis-label').map((n) => n.textContent);
  assert.ok(axisLabelsTurn.includes('12/01') && axisLabelsTurn.includes('12/04'));
});

test('efficiency-compare-bridge: multi-project flat sidebar resolves the clicked project (not the first expanded project)', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const vm = await import('node:vm');
  const { fileURLToPath } = await import('node:url');
  const { createMockDom } = await import('./mock-dom.mjs');

  const effBridgePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../prism/efficiency-compare-bridge.js'
  );
  const { document, body } = createMockDom({
    onCreateElement(el) {
      el.dataset = {};
      el.click = function click() {
        this.dispatchEvent({ type: 'click', target: this });
      };
    },
  });

  // Flat multi-project sidebar container where the FIRST project is expanded (aria-expanded="true")
  // and each project's "..." menu button is a SIBLING of [data-testid="project-header"].
  const sidebarSplit = document.createElement('div');
  sidebarSplit.setAttribute('data-testid', 'sidebar-split');
  const flatList = document.createElement('div');

  const firstHeaderRow = document.createElement('div');
  const firstHdr = document.createElement('button');
  firstHdr.setAttribute('data-testid', 'project-header');
  firstHdr.setAttribute('aria-expanded', 'true');
  firstHdr.textContent = 'Onell Laptop Recommendation';
  const firstMenuBtn = document.createElement('button');
  firstMenuBtn.setAttribute('aria-haspopup', 'menu');
  firstHeaderRow.appendChild(firstHdr);
  firstHeaderRow.appendChild(firstMenuBtn);

  const firstConv = document.createElement('div');
  firstConv.setAttribute('data-testid', 'conversation-row-sidebar');
  firstConv.setAttribute('href', '/c/44444444-4444-4444-8444-444444444444');
  firstConv.textContent = 'Data Science Laptop Search';

  const secondHeaderRow = document.createElement('div');
  const secondHdr = document.createElement('button');
  secondHdr.setAttribute('data-testid', 'project-header');
  secondHdr.setAttribute('aria-expanded', 'true');
  secondHdr.textContent = 'Usage Monitor';
  const secondMenuBtn = document.createElement('button');
  secondMenuBtn.setAttribute('aria-haspopup', 'menu');
  const secondMenuIcon = document.createElement('span');
  secondMenuBtn.appendChild(secondMenuIcon);
  secondHeaderRow.appendChild(secondHdr);
  secondHeaderRow.appendChild(secondMenuBtn);

  const secondConv = document.createElement('div');
  secondConv.setAttribute('data-testid', 'conversation-row-sidebar');
  secondConv.setAttribute('href', '/c/55555555-5555-4555-8555-555555555555');
  const secondConvTitle = document.createElement('span');
  secondConvTitle.className = 'truncate';
  secondConvTitle.textContent = 'Improve Pinned Conversations';
  secondConv.appendChild(secondConvTitle);

  flatList.appendChild(firstHeaderRow);
  flatList.appendChild(firstConv);
  flatList.appendChild(secondHeaderRow);
  flatList.appendChild(secondConv);
  sidebarSplit.appendChild(flatList);
  body.appendChild(sidebarSplit);

  const store = new Map();
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  const winListeners = new Map();
  const mutObservers = [];
  const locationObj = {
    host: '127.0.0.1:45929',
    pathname: '/c/55555555-5555-4555-8555-555555555555',
    search: '',
    href: 'https://127.0.0.1:45929/c/55555555-5555-4555-8555-555555555555',
  };
  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  class TrackedObserver {
    constructor(cb) {
      this.cb = cb;
      mutObservers.push(this);
    }
    observe() {}
    disconnect() {}
    emitAdded(node) {
      this.cb([{ addedNodes: [node] }]);
    }
  }
  const windowObj = {
    document,
    location: locationObj,
    localStorage,
    __AGUsageMonitorOverlay: {
      openEfficiencyComparison() { return true; },
      closeEfficiencyComparison() { return true; },
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(ev) {
      for (const fn of [...(winListeners.get(ev.type) || [])]) fn(ev);
    },
  };
  const sandbox = {
    globalThis: null,
    window: windowObj,
    document,
    location: locationObj,
    localStorage,
    URLSearchParams,
    CustomEvent: MockCustomEvent,
    MutationObserver: TrackedObserver,
    setTimeout: (fn, delay = 0) => {
      if (delay <= 80) {
        fn();
        return 0;
      }
      return 1;
    },
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
  };
  sandbox.globalThis = sandbox;
  windowObj.globalThis = sandbox;

  vm.runInNewContext(fs.readFileSync(effBridgePath, 'utf8'), sandbox, {
    filename: 'efficiency-compare-bridge.js',
  });
  const effApi = sandbox.__agPrismEfficiencyCompare;

  const spawnPopup = (items) => {
    const popup = document.createElement('div');
    popup.setAttribute('data-testid', 'context-menu-popup');
    popup.setAttribute('role', 'menu');
    for (const txt of items) {
      const it = document.createElement('div');
      it.setAttribute('role', 'menuitem');
      it.textContent = txt;
      popup.appendChild(it);
    }
    body.appendChild(popup);
    for (const obs of mutObservers) obs.emitAdded(popup);
    return popup;
  };

  try {
    effApi.sync();

    // 1. Clicking sibling "..." icon next to Usage Monitor project header resolves Usage Monitor (NOT Onell)
    windowObj.dispatchEvent({ type: 'pointerdown', button: 0, target: secondMenuIcon });
    const pMenu = spawnPopup(['Pin Entire Project', 'Close Project']);
    const pBtn = pMenu.querySelector('.ag-eff-menu-item[data-eff-kind="project"]');
    assert.ok(pBtn, 'Sibling project menu trigger must inject Project efficiency');
    assert.equal(pBtn.getAttribute('data-ag-eff-project'), 'usage monitor');
    pBtn.click();
    pMenu.remove();
    assert.equal(effApi.getItems().length, 1);
    assert.equal(effApi.getItems()[0].id, 'project:usage monitor');
    assert.equal(firstHdr.querySelector('.ag-eff-compare-dot'), null, 'First project must NOT get dot');
    assert.ok(secondHdr.querySelector('.ag-eff-compare-dot'), 'Clicked project must get dot');

    // Clear item before next check
    effApi.removeProject('usage monitor');
    assert.equal(effApi.getItems().length, 0);

    // 2. Even without a fresh pointerdown (e.g. keyboard open), open trigger aria-expanded="true" on
    //    Usage Monitor's sibling button resolves Usage Monitor instead of Onell's expanded folder header
    secondMenuBtn.setAttribute('aria-expanded', 'true');
    const pMenuKb = spawnPopup(['Pin Entire Project', 'Close Project']);
    const pBtnKb = pMenuKb.querySelector('.ag-eff-menu-item[data-eff-kind="project"]');
    assert.ok(pBtnKb);
    assert.equal(pBtnKb.getAttribute('data-ag-eff-project'), 'usage monitor');
    pMenuKb.remove();
    secondMenuBtn.removeAttribute('aria-expanded');

    // 3. Clicking a conversation under Usage Monitor in a flat multi-project list resolves Usage Monitor
    windowObj.dispatchEvent({ type: 'pointerdown', button: 0, target: secondConvTitle });
    const cMenu = spawnPopup(['Rename', 'Archive']);
    const cProjBtn = cMenu.querySelector('.ag-eff-menu-item[data-eff-kind="project"]');
    assert.ok(cProjBtn, 'Conversation under second project must include Project efficiency');
    assert.equal(cProjBtn.getAttribute('data-ag-eff-project'), 'usage monitor');
    cMenu.remove();
  } finally {
    effApi.destroy();
  }
});

test('quota-ledger: indexed binary-search reconcileStepsWithLedger handles unsorted multi-pool steps and stays fast at scale', () => {
  const baseTs = Date.parse('2026-12-01T00:00:00Z');
  const steps = [];
  const pools = ['Gemini', 'Claude & GPT'];
  for (let i = 0; i < 8000; i += 1) {
    // Deliberately reverse/interleave timestamps to verify sorting + original index preservation
    const rev = 7999 - i;
    steps.push({
      createdAtMs: baseTs + rev * 5000,
      poolKey: pools[i % 2],
      cascadeId: `conv-${rev % 10}`,
      apiCostUsd: 0.05 + (i % 4) * 0.02,
      totalTokens: 1000,
    });
  }
  const ledgerEntries = [];
  for (let j = 1; j <= 400; j += 1) {
    ledgerEntries.push({
      ts: baseTs + j * 100_000,
      prevTs: baseTs + (j - 1) * 100_000,
      pool: pools[j % 2],
      win: '5h',
      netDeltaPct: 0.5,
      cascadeIds: [`conv-${j % 10}`],
    });
  }
  const t0 = performance.now();
  const res = reconcileStepsWithLedger(steps, ledgerEntries, () => ({
    ratePctPerUsd: 2.0,
    win: '5h',
    basis: '5h_calibrated',
    isWeeklyOnly: false,
  }));
  const elapsedMs = performance.now() - t0;
  assert.equal(res.length, steps.length);
  const observedCount = res.filter((r) => r.quotaBasis === '5h_observed').length;
  assert.ok(observedCount > 0, 'Expected observed ledger reconciliations');
  assert.ok(elapsedMs < 250, `Expected O((N+L)logN) reconciliation < 250ms, got ${elapsedMs.toFixed(1)}ms`);
});


