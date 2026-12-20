/**
 * Phase 7B tests:
 *  - Standalone /fork root session isolation & cache self-healing (local-scanner.mjs)
 *  - RetrieveUserQuotaSummary 404/UNIMPLEMENTED graceful fallback (ls-rpc.mjs)
 *  - Gray-route / backend route mismatch detection & UI badges (trajectory-metrics.mjs, stepColumnRegistry.js, ContextWindowWidget.js)
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { backendHarness } from './backend-harness.mjs';
import {
  resolveConversationParentContext,
  sanitizeStandaloneForkCacheEntry,
} from '../backend/local-scanner.mjs';
import {
  getOfficialQuotaSummary,
  isQuotaRpcUnsupportedError,
} from '../backend/ls-rpc.mjs';
import { lsRuntimeEndpoint } from '../backend/config.mjs';
import {
  detectRouteMismatch,
  extractModelSteps,
  GRAY_ROUTE_SUFFIX_RE,
  MEASUREMENT_VERSION,
  MODEL_IDENTITY_VERSION,
  normalizeCachedStep,
} from '../trajectory-metrics.mjs';

test('resolveConversationParentContext & sanitizeStandaloneForkCacheEntry keep standalone /fork as root while keeping /btw & subagents child', () => {
  const parentId = '11111111-1111-4111-8111-111111111111';
  const forkId = '22222222-2222-4222-8222-222222222222';
  const btwId = '33333333-3333-4333-8333-333333333333';
  const subId = '44444444-4444-4444-8444-444444444444';

  const standaloneFork = resolveConversationParentContext({
    cidLower: forkId,
    isSideQuestion: false,
    item: { forkParentConversationId: parentId },
    localSum: { forkParentConversationId: parentId },
    sqParentInfo: null,
    cached: {
      isSubagent: true,
      parentConversationId: parentId,
      rootConversationId: parentId,
    },
  });
  assert.equal(standaloneFork.isStandaloneForkRoot, true);
  assert.equal(standaloneFork.isSubagent, false);
  assert.equal(standaloneFork.parentConversationId, '');
  assert.equal(standaloneFork.rootConversationId, '');

  const cleaned = sanitizeStandaloneForkCacheEntry({
    title: 'Forked session',
    signature: 'sig-1',
    steps: [{ stepIndex: 1 }],
    isSubagent: true,
    parentConversationId: parentId,
    parentCascadeId: parentId,
    rootConversationId: parentId,
    remoteIncMeta: {
      trajectoryMetadata: {
        parentConversationId: parentId,
        rootConversationId: parentId,
        keepMe: 'ok',
      },
    },
  });
  assert.ok(cleaned);
  assert.equal('isSubagent' in cleaned, false);
  assert.equal('parentConversationId' in cleaned, false);
  assert.equal('parentCascadeId' in cleaned, false);
  assert.equal('rootConversationId' in cleaned, false);
  assert.equal(cleaned.title, 'Forked session');
  assert.equal(cleaned.steps.length, 1);
  assert.equal(cleaned.remoteIncMeta.trajectoryMetadata.keepMe, 'ok');
  assert.equal('parentConversationId' in cleaned.remoteIncMeta.trajectoryMetadata, false);
  assert.equal(sanitizeStandaloneForkCacheEntry({ title: 'Clean root', steps: [] }), null);

  const sideQuestion = resolveConversationParentContext({
    cidLower: btwId,
    isSideQuestion: true,
    item: { forkParentConversationId: parentId },
    localSum: null,
    sqParentInfo: null,
    cached: null,
  });
  assert.equal(sideQuestion.isStandaloneForkRoot, false);
  assert.equal(sideQuestion.isSubagent, true);
  assert.equal(sideQuestion.parentConversationId, parentId);
  assert.equal(sideQuestion.rootConversationId, parentId);

  const realSub = resolveConversationParentContext({
    cidLower: subId,
    isSideQuestion: false,
    item: { trajectoryMetadata: { parentConversationId: parentId, rootConversationId: parentId }, forkParentConversationId: parentId },
    localSum: null,
    sqParentInfo: null,
    cached: null,
  });
  assert.equal(realSub.isStandaloneForkRoot, false);
  assert.equal(realSub.isSubagent, true);
  assert.equal(realSub.parentConversationId, parentId);
});

test('backendHarness isolates standalone /fork conversation as root and heals poisoned cache entry', async () => {
  const parentCid = 'aaaaaaaa-0000-4000-8000-000000000001';
  const forkCid = 'bbbbbbbb-0000-4000-8000-000000000002';
  const h = backendHarness({
    summaries: {
      [parentCid]: {
        cascadeId: parentCid,
        annotations: { title: 'Parent Session' },
        lastModifiedTime: '2026-12-09T10:00:00Z',
        stepCount: 1,
      },
      [forkCid]: {
        cascadeId: forkCid,
        annotations: { title: 'Forked Branch' },
        forkParentConversationId: parentCid,
        lastModifiedTime: '2026-12-09T10:05:00Z',
        stepCount: 1,
      },
    },
    cache: {
      [parentCid]: {
        signature: '9:1:2026-12-09T10:00:00Z',
        title: 'Parent Session',
        subagentRefs: [],
        steps: [],
      },
      [forkCid]: {
        signature: '9:1:2026-12-09T10:05:00Z',
        title: 'Forked Branch',
        isSubagent: true,
        parentConversationId: parentCid,
        rootConversationId: parentCid,
        subagentRefs: [],
        steps: [],
      },
    },
  });

  const payload = await h.buildTelemetryPayloadInternal(forkCid, false);
  const convIds = payload.conversations.map((c) => c.cascadeId.toLowerCase());
  assert.ok(convIds.includes(parentCid), 'Parent stays top-level conversation');
  assert.ok(convIds.includes(forkCid), 'Standalone /fork stays top-level root conversation');
  const parentSummary = payload.conversations.find((c) => c.cascadeId.toLowerCase() === parentCid);
  assert.equal(parentSummary.subagentCount, 0, 'Standalone /fork is not folded under parent');
  const healed = h.getCachedTrajectory(forkCid);
  assert.equal(healed.isSubagent, undefined, 'Cached entry has isSubagent stripped');
  assert.equal(healed.parentConversationId, undefined, 'Cached entry has parentConversationId stripped');
});

test('getOfficialQuotaSummary handles 404/UNIMPLEMENTED gracefully with single warn per generation and backoff', async () => {
  assert.equal(isQuotaRpcUnsupportedError(new Error('RPC RetrieveUserQuotaSummary failed (404): not found')), true);
  assert.equal(isQuotaRpcUnsupportedError(new Error('UNIMPLEMENTED: method removed')), true);
  assert.equal(isQuotaRpcUnsupportedError(new Error('ECONNREFUSED')), false);

  const prevAddr = lsRuntimeEndpoint.addr;
  const prevBase = lsRuntimeEndpoint.baseUrl;
  const prevCsrf = lsRuntimeEndpoint.csrfToken;
  const prevFetch = globalThis.fetch;
  const origWarn = console.warn;
  const origError = console.error;

  const warnings = [];
  const errors = [];
  let rpcCalls = 0;

  try {
    lsRuntimeEndpoint.addr = '127.0.0.1:49999';
    lsRuntimeEndpoint.baseUrl = 'http://127.0.0.1:49999';
    lsRuntimeEndpoint.csrfToken = 'test-csrf';

    console.warn = (msg) => warnings.push(String(msg));
    console.error = (msg) => errors.push(String(msg));
    globalThis.fetch = async () => {
      rpcCalls += 1;
      return {
        ok: false,
        status: 404,
        text: async () => '{"code":"unimplemented","message":"UNIMPLEMENTED"}',
      };
    };

    const res1 = await getOfficialQuotaSummary(true, 'acct-a@example.com');
    assert.equal(res1.unsupported, true);
    assert.equal(res1.refreshFailed, false);
    assert.equal(warnings.length, 1);
    assert.equal(errors.length, 0);

    // Second call with forceRefresh=false hits backoff without extra RPC or warning
    const res2 = await getOfficialQuotaSummary(false, 'acct-a@example.com');
    assert.equal(res2.unsupported, true);
    assert.equal(res2.fromCache, true);
    assert.equal(rpcCalls, 1);
    assert.equal(warnings.length, 1);
    assert.equal(errors.length, 0);

    // Switching account resets unsupported warning state for the new generation
    const res3 = await getOfficialQuotaSummary(true, 'acct-b@example.com');
    assert.equal(res3.unsupported, true);
    assert.equal(rpcCalls, 2);
    assert.equal(warnings.length, 2);
    assert.equal(errors.length, 0);
  } finally {
    lsRuntimeEndpoint.addr = prevAddr;
    lsRuntimeEndpoint.baseUrl = prevBase;
    lsRuntimeEndpoint.csrfToken = prevCsrf;
    globalThis.fetch = prevFetch;
    console.warn = origWarn;
    console.error = origError;
  }
});

test('detectRouteMismatch & extractModelSteps detect gray-routes and family mismatches without false positives', () => {
  assert.ok(GRAY_ROUTE_SUFFIX_RE.test('claude-sonnet-4-6-canary'));
  assert.ok(GRAY_ROUTE_SUFFIX_RE.test('gemini-4-pro-tiered'));
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini 3 Flash', routedModel: 'claude-sonnet-4-6' }), true);
  assert.equal(detectRouteMismatch({ selectedModel: 'Claude Sonnet 4.6', routedModel: 'claude-sonnet-4-6-canary' }), true);
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini 3 Pro', routedModel: 'gemini-3-pro', modelEnum: 'MODEL_UNKNOWN_INTERNAL', knownModelEnums: ['MODEL_GEMINI_3_PRO'] }), true);

  // Exemptions
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini 3 Flash', routedModel: 'gemini-3-flash', customMetadata: { used_claude: true } }), false, 'Sticky used_claude on Gemini step exempted');
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini 4', routedModel: 'Gemini 4 Pro' }), false, 'gemini 4 -> gemini 4 pro exempted');
  assert.equal(detectRouteMismatch({ selectedModel: 'auto', routedModel: 'claude-sonnet-4-6' }), false, 'auto selector exempted');
  assert.equal(detectRouteMismatch({ selectedModel: 'Claude Sonnet 4.6', routedModel: 'claude-sonnet-4-6' }), false, 'Matching model not flagged');

  const rawSteps = [
    {
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        createdAt: '2026-12-09T10:00:00.000Z',
        completedAt: '2026-12-09T10:00:02.000Z',
        modelUsage: { model: 'gemini-3-flash', inputTokens: '100', outputTokens: '50' },
        generatorMetadata: [
          {
            chatModel: {
              model: 'gemini-3-flash',
              modelDisplayName: 'Gemini 3 Flash',
              responseModel: 'claude-sonnet-4-6',
              usage: { inputTokens: '100', outputTokens: '50' },
            },
          },
        ],
      },
    },
    {
      status: 'CORTEX_STEP_STATUS_DONE',
      plannerResponse: { toolCalls: [{ name: 'exit_plan_mode' }] },
      metadata: {
        createdAt: '2026-12-09T10:01:00.000Z',
        completedAt: '2026-12-09T10:01:02.000Z',
        modelUsage: { model: 'MODEL_PLACEHOLDER_M667', inputTokens: '100', outputTokens: '50' },
        generatorMetadata: [
          {
            plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M667', planExecuteConfig: { executionModel: 'gemini-3-flash' } },
            chatModel: {
              model: 'MODEL_PLACEHOLDER_M667',
              modelDisplayName: 'Orchestrator (Xenon)',
              responseModel: 'gemini-pro-orchestrator-xenon',
              usage: { inputTokens: '100', outputTokens: '50' },
            },
          },
        ],
      },
    },
  ];
  const steps = extractModelSteps(rawSteps, []);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].routeMismatch, true, 'Non-orchestrator family mismatch flagged');
  assert.equal(steps[0].selectedModel, 'Gemini 3 Flash');
  assert.equal(steps[0].routedModel, 'claude-sonnet-4-6');
  assert.equal(Boolean(steps[1].routeMismatch), false, 'Orchestrator planner/implementor steps exempted');
});

test('detectRouteMismatch & normalizeCachedStep treat Gemini codenames without "4" as matching gemini-4-* routes', () => {
  // Gemini codename models displayed without "4" match their gemini-4-* backend routes
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini Neon', routedModel: 'gemini-4-neon' }), false);
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini Neon (High)', routedModel: 'gemini-4-neon' }), false);
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini Neon (XHigh)', routedModel: 'gemini-4-neon-xhigh' }), false);
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini 4 Neon (High)', routedModel: 'gemini-neon' }), false);
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini Carbon (Medium)', routedModel: 'gemini-4-carbon' }), false);
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini Argon (High)', routedModel: 'gemini-4-argon' }), false);
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini Hydrogen (High)', routedModel: 'gemini-4-hydrogen' }), false);
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini Helium (High)', routedModel: 'gemini-4-helium' }), false);
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini Helium (Medium)', routedModel: 'gemini-helium' }), false);
  assert.equal(detectRouteMismatch({ selectedModel: 'MODEL_PLACEHOLDER_M556', routedModel: 'gemini-4-helium' }), false);
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini Helix (Low)', routedModel: 'gemini-4-helix' }), false);

  // Genuine mismatches and gray-routes remain flagged
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini Neon (High)', routedModel: 'gemini-4-carbon' }), true);
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini Neon (High)', routedModel: 'gemini-4-neon-tiered' }), true);
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini Neon (High)', routedModel: 'claude-sonnet-4-6' }), true);
  assert.equal(detectRouteMismatch({ selectedModel: 'Gemini Flash', routedModel: 'gemini-4-flash' }), true);

  // End-to-end extraction with Gemini Neon display name and gemini-4-neon responseModel
  const extracted = extractModelSteps(
    [
      {
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: {
          createdAt: '2026-12-19T19:00:00.000Z',
          completedAt: '2026-12-19T19:00:02.000Z',
          modelUsage: { model: 'MODEL_PLACEHOLDER_M535', inputTokens: '100', outputTokens: '50' },
          generatorMetadata: [
            {
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M535',
                modelDisplayName: 'Gemini Neon (High)',
                responseModel: 'gemini-4-neon',
                usage: { inputTokens: '100', outputTokens: '50' },
              },
            },
          ],
        },
      },
    ],
    []
  );
  assert.equal(extracted.length, 1);
  assert.equal(Boolean(extracted[0].routeMismatch), false, 'Gemini Neon (High) -> gemini-4-neon must not be flagged');

  // Cached step self-healing clears stale false-positive routeMismatch without clearing genuine ones
  const baseCached = {
    measurementVersion: MEASUREMENT_VERSION,
    modelIdentityVersion: MODEL_IDENTITY_VERSION,
    inputTokens: 100,
    cacheReadTokens: 0,
    outputTokens: 50,
    thinkingTokens: 10,
    responseTokens: 40,
  };
  const healed = normalizeCachedStep({
    ...baseCached,
    selectedModel: 'Gemini Neon (High)',
    routedModel: 'gemini-4-neon',
    routeMismatch: true,
  });
  assert.equal(Boolean(healed.routeMismatch), false, 'Stale cached Gemini Neon -> gemini-4-neon mismatch cleared');

  const genuineFamily = normalizeCachedStep({
    ...baseCached,
    selectedModel: 'Gemini Neon (High)',
    routedModel: 'claude-sonnet-4-6',
    routeMismatch: true,
  });
  assert.equal(genuineFamily.routeMismatch, true, 'Genuine cached family mismatch preserved');

  const genuineGray = normalizeCachedStep({
    ...baseCached,
    selectedModel: 'Gemini Neon (High)',
    routedModel: 'gemini-4-neon-tiered',
    routeMismatch: true,
  });
  assert.equal(genuineGray.routeMismatch, true, 'Genuine cached gray-route mismatch preserved');

  const unknownRouted = normalizeCachedStep({
    ...baseCached,
    selectedModel: 'Gemini Neon (High)',
    routedModel: 'internal-mystery-route',
    routeMismatch: true,
  });
  assert.equal(unknownRouted.routeMismatch, true, 'Cached mismatch with unrecognized routed model preserved');
});
