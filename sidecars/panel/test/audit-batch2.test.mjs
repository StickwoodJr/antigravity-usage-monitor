import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  QR_DUAL_REFUND_SYNC_MAX_GAP_MS,
  QR_TENTATIVE_CONCURRENT_LEASE_SHARE_EVICT,
  QR_TENTATIVE_CONCURRENT_STEPS_EVICT,
  QR_TENTATIVE_MIN_AGE_CONCURRENT_MS,
  QR_TENTATIVE_MIN_AGE_SOLO_MS,
  QR_TENTATIVE_SOLO_LEASE_SHARE_EVICT,
} from '../backend/quota-reservation.mjs';
import { buildOfficialQuotaPools } from '../backend/quota-pools.mjs';
import { resolveModelInfo } from '../backend/model-pricing.mjs';
import {
  alignContextChannelsToPrompt,
  isReliableApiContextPrompt,
} from '../shared/telemetry-display-rules.mjs';
import { extractActiveBackgroundTasks } from '../trajectory-metrics.mjs';
import { discoverAntigravityLsEndpoint } from '../backend/ls-discovery.mjs';
import { readLocalSummarySnapshot, hasBuiltinNodeSqlite } from '../backend/cli-sqlite-reader.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const panelRoot = path.resolve(__dirname, '..');

test('C3: quota-reservation exports tentative eviction guards & usage-aggregator preserves rawCascadeId for active subagents', () => {
  assert.equal(QR_TENTATIVE_MIN_AGE_SOLO_MS, 45_000);
  assert.equal(QR_TENTATIVE_MIN_AGE_CONCURRENT_MS, 90_000);
  assert.equal(QR_TENTATIVE_CONCURRENT_STEPS_EVICT, 4);
  assert.equal(QR_TENTATIVE_SOLO_LEASE_SHARE_EVICT, 0.3);
  assert.equal(QR_TENTATIVE_CONCURRENT_LEASE_SHARE_EVICT, 0.45);
  assert.equal(QR_DUAL_REFUND_SYNC_MAX_GAP_MS, 5 * 60 * 1000);

  const aggSrc = fs.readFileSync(path.join(panelRoot, 'backend/usage-aggregator.mjs'), 'utf8');
  assert.match(aggSrc, /SUBAGENT_CONCURRENCY_WINDOW_MS\s*=\s*3\s*\*\s*60\s*\*\s*1000/);
  assert.match(aggSrc, /rawCascadeId:\s*cidLower/);

  // Verify fork quota-efficiency hooks remain intact in quota-reservation.mjs
  const qrSrc = fs.readFileSync(path.join(panelRoot, 'backend/quota-reservation.mjs'), 'utf8');
  assert.match(qrSrc, /variantRates/);
  assert.match(qrSrc, /onSettledDelta/);
  assert.match(qrSrc, /getCalibratedRateMap/);
  assert.match(qrSrc, /qrIsDualWindowPostRefundReplicaBounce/);
});

test('H6: quota-pools supports counted remaining_amount/total_amount and informational-only buckets; telemetry-builder handles Team/Workspace/Starter/PAYG tiers', () => {
  const nowMs = Date.UTC(2026, 11, 17, 18, 0, 0);
  const res = buildOfficialQuotaPools(
    {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            {
              bucketId: 'gemini-starter-counted',
              window: 'weekly',
              remaining_amount: 30,
              total_amount: 100,
              resetTime: new Date(nowMs + 3 * 24 * 3600 * 1000).toISOString(),
            },
          ],
        },
        {
          displayName: 'Workspace Informational',
          buckets: [
            {
              bucketId: 'ws-info-only',
              window: 'weekly',
              informational_only: true,
              resetTime: new Date(nowMs + 3 * 24 * 3600 * 1000).toISOString(),
            },
          ],
        },
      ],
    },
    []
  );

  const geminiPool = res.quotaPoolsMap.get('Gemini');
  assert.equal(geminiPool?.isAvailable, true);
  assert.equal(geminiPool?.isCounted, true);
  assert.equal(geminiPool?.remainingAmount, 30);
  assert.equal(geminiPool?.totalAmount, 100);
  assert.equal(geminiPool?.weeklyRemainingPct, 30);

  // Informational-only bucket without fraction must NOT fabricate 0% depletion
  assert.equal(res.quotaPoolsMap.has('Workspace Informational'), false);

  const tbSrc = fs.readFileSync(path.join(panelRoot, 'backend/telemetry-builder.mjs'), 'utf8');
  assert.match(tbSrc, /isTeamPremiumTier/);
  assert.match(tbSrc, /isTeamStandardTier/);
  assert.match(tbSrc, /isWorkspaceTier/);
  assert.match(tbSrc, /isStarterTier/);
  assert.match(tbSrc, /isPaygTier/);
});

test('H7: cli-sqlite-reader prefers newer IDLE desktop row over older native CLI RUNNING row', async (t) => {
  if (!hasBuiltinNodeSqlite()) {
    t.skip('node:sqlite not available');
    return;
  }
  const { DatabaseSync } = await import('node:sqlite');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'um-h7-cli-running-'));
  const cliRoot = path.join(tmpDir, 'antigravity-cli');
  const appRoot = path.join(tmpDir, 'antigravity');
  fs.mkdirSync(cliRoot, { recursive: true });
  fs.mkdirSync(appRoot, { recursive: true });

  const schema = `
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      status TEXT,
      parent_conversation_id TEXT,
      agent_name TEXT,
      not_fully_idle INTEGER,
      killed INTEGER,
      step_count INTEGER,
      last_modified_time TEXT,
      app_data_dir TEXT
    );
  `;
  const cid = '11111111-2222-3333-4444-555555555555';
  try {
    const cliDb = new DatabaseSync(path.join(cliRoot, 'conversation_summaries.db'));
    cliDb.exec(schema);
    cliDb
      .prepare(
        `INSERT INTO conversation_summaries VALUES (?, ?, ?, '', '', 0, 0, 5, ?, 'antigravity-cli')`
      )
      .run(cid, 'CLI Session', 'CASCADE_RUN_STATUS_RUNNING', '2026-12-17T10:00:00Z');
    cliDb.close();

    const appDb = new DatabaseSync(path.join(appRoot, 'conversation_summaries.db'));
    appDb.exec(schema);
    appDb
      .prepare(
        `INSERT INTO conversation_summaries VALUES (?, ?, ?, '', '', 0, 0, 6, ?, 'antigravity-cli')`
      )
      .run(cid, 'CLI Session', 'CASCADE_RUN_STATUS_IDLE', '2026-12-17T10:05:00Z');
    appDb.close();

    const snap = readLocalSummarySnapshot([appRoot, cliRoot], { forceRefresh: true });
    assert.equal(snap.byId.get(cid)?.status, 'CASCADE_RUN_STATUS_IDLE');
    assert.equal(snap.summariesObj[cid]?.fromLocalDb, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('H8: extractActiveBackgroundTasks filters killed tasks and server-restarted tasks while keeping live non-daemon tasks', () => {
  const cid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const steps = [
    {
      stepIndex: 1,
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      metadata: {
        createdAt: '2026-12-17T10:00:00.000Z',
        sourceTrajectoryStepInfo: { cascadeId: cid },
      },
      taskDetails: { status: 2, taskId: `${cid}/task-1`, title: 'Killed task' },
    },
    {
      stepIndex: 2,
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      metadata: {
        createdAt: '2026-12-17T10:00:05.000Z',
        sourceTrajectoryStepInfo: { cascadeId: cid },
        toolCall: { name: 'run_command', arguments: JSON.stringify({ IsDaemon: true }) },
      },
      taskDetails: { status: 2, taskId: `${cid}/task-2`, title: 'Dev server daemon' },
    },
    {
      stepIndex: 3,
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        completedAt: '2026-12-17T10:00:10.000Z',
        sourceTrajectoryStepInfo: { cascadeId: cid },
        toolCall: {
          name: 'default_api:manage_task',
          status: 'DONE',
          arguments: JSON.stringify({ Action: 'kill', TaskId: 'task-1' }),
        },
      },
    },
    {
      stepIndex: 4,
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      metadata: {
        createdAt: '2026-12-17T10:00:15.000Z',
        sourceTrajectoryStepInfo: { cascadeId: cid },
      },
      taskDetails: { status: 2, taskId: `${cid}/task-4`, title: 'Still running build' },
    },
  ];
  const activeBeforeRestart = extractActiveBackgroundTasks(steps);
  assert.equal(activeBeforeRestart.length, 1);
  assert.equal(activeBeforeRestart[0].taskId, `${cid}/task-4`);

  // After server restart system notice, task-4 must also be cleared
  const withRestart = [
    ...steps,
    {
      stepIndex: 5,
      type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
      metadata: {
        createdAt: '2026-12-17T10:01:00.000Z',
        sourceTrajectoryStepInfo: { cascadeId: cid },
      },
      systemMessage: {
        message:
          '[Message] timestamp=2026-12-17T10:01:00Z sender=system content=[Notice] All your subagents and background tasks have been stopped due to server restart.',
      },
    },
  ];
  assert.equal(extractActiveBackgroundTasks(withRestart).length, 0);
});

test('H9: 3P Claude/GPT models carrying API_PROVIDER_GOOGLE_GEMINI are not misattributed to Gemini family', () => {
  const claudeViaGeminiProv = resolveModelInfo(
    'claude-sonnet-4-6',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI'
  );
  assert.equal(claudeViaGeminiProv.family, 'Claude');

  const gptViaGeminiProv = resolveModelInfo(
    'gpt-5.4-codex',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI'
  );
  assert.equal(gptViaGeminiProv.family, 'GPT');

  const geminiNative = resolveModelInfo(
    'gemini-4-neon',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI'
  );
  assert.equal(geminiNative.family, 'Gemini');
});

test('H10: isReliableApiContextPrompt & alignContextChannelsToPrompt rescale multi-image inflated context estimates', () => {
  assert.equal(
    isReliableApiContextPrompt({
      promptTokens: 32_000,
      cacheReadTokens: 28_000,
      rawBreakdownTotal: 110_000,
      nonEvictableRawTotal: 18_000,
    }),
    true
  );
  // Tiny synthetic stub with no cache must still be rejected
  assert.equal(
    isReliableApiContextPrompt({
      promptTokens: 200,
      cacheReadTokens: 0,
      rawBreakdownTotal: 100_000,
      nonEvictableRawTotal: 18_000,
    }),
    false
  );

  const aligned = alignContextChannelsToPrompt(
    {
      systemTools: 10_000,
      mcpTools: 4_000,
      skills: 2_000,
      systemPrompt: 3_000,
      userRules: 1_000,
      checkpoint: 0,
      userInput: 60_000,
      assistant: 10_000,
      toolResults: 20_000,
      subagent: 0,
    },
    32_000
  );
  const sum = Object.values(aligned).reduce((a, b) => a + b, 0);
  assert.equal(sum, 32_000);
  // Static channels preserved near 0.72x (~14,400), bloat squeezed out of dynamic channels
  const staticSum =
    aligned.systemTools +
    aligned.mcpTools +
    aligned.skills +
    aligned.systemPrompt +
    aligned.userRules;
  assert.ok(staticSum >= 12_000 && staticSum <= 16_000, `Expected anchored static sum, got ${staticSum}`);
});

test('H14: ls-discovery accepts empty-CSRF daemon hub_*.json candidate', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'um-h14-ls-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'hub_test.json'),
      JSON.stringify({ pid: process.pid, httpPort: 44123, csrfToken: '' }),
      'utf8'
    );
    const seenHeaders = [];
    const ep = await discoverAntigravityLsEndpoint({
      daemonDirs: [tmpDir],
      isPidAliveFn: () => true,
      fetchFn: async (url, init) => {
        seenHeaders.push(init?.headers || {});
        return { ok: url.includes(':44123/') };
      },
    });
    assert.equal(ep?.baseUrl, 'http://127.0.0.1:44123');
    assert.equal(ep?.csrfToken, '');
    assert.equal('x-codeium-csrf-token' in (seenHeaders[0] || {}), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('H15 & H16: telemetry-builder preserves deferredCascadeIds and local-scanner passes { cascadeId, isRunning } to offline SQLite reader', () => {
  const tbSrc = fs.readFileSync(path.join(panelRoot, 'backend/telemetry-builder.mjs'), 'utf8');
  assert.match(tbSrc, /return\s*\{\s*\.\.\.sessions,\s*conversations,\s*activeConvSummary,\s*activeCascadeId,\s*\};/);

  const scannerSrc = fs.readFileSync(path.join(panelRoot, 'backend/local-scanner.mjs'), 'utf8');
  assert.match(scannerSrc, /readLocalSqliteTrajectory\(sqliteDbPath,\s*\{\s*cascadeId:\s*cidLower,\s*isRunning:\s*isOfflineRunning/);
});
