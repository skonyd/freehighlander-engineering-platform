import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { createKuikaDashboardServer } from '../dist/index.js';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'freehighlander-dashboard-'));
  const file = path.join(root, 'telemetry.sqlite');
  const db = new DatabaseSync(file);

  db.exec(`
    CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL) STRICT;
    INSERT INTO schema_migrations VALUES (1, '2026-09-19T20:00:00.000Z');

    CREATE TABLE runs(
      run_id TEXT PRIMARY KEY, task_id TEXT, first_timestamp TEXT NOT NULL, last_timestamp TEXT NOT NULL,
      status TEXT, repository TEXT, pull_request INTEGER, branch TEXT, base_sha TEXT, head_sha TEXT,
      workflow_id TEXT, workflow_version TEXT, workflow_hash TEXT, human_required INTEGER NOT NULL,
      event_count INTEGER NOT NULL, model_call_count INTEGER NOT NULL, last_event_type TEXT NOT NULL
    ) STRICT;

    CREATE TABLE events(
      id INTEGER PRIMARY KEY AUTOINCREMENT, event_hash TEXT NOT NULL UNIQUE, schema_version INTEGER NOT NULL,
      type TEXT NOT NULL, timestamp TEXT NOT NULL, run_id TEXT NOT NULL, task_id TEXT,
      workflow_id TEXT, workflow_version TEXT, workflow_hash TEXT, node_id TEXT, node_type TEXT,
      logical_role TEXT, binding_id TEXT, provider TEXT, model TEXT, effort TEXT, status TEXT, result TEXT,
      duration_ms INTEGER, retry_count INTEGER, fallback_count INTEGER, failure_class TEXT,
      input_tokens INTEGER, cached_input_tokens INTEGER, cache_write_tokens INTEGER, output_tokens INTEGER,
      reasoning_tokens INTEGER, total_tokens INTEGER, estimated_cost_usd REAL, actual_cost_usd REAL,
      budget_scope TEXT, budget_action TEXT, event_json TEXT NOT NULL
    ) STRICT;

    CREATE TABLE model_calls(
      event_hash TEXT PRIMARY KEY, run_id TEXT NOT NULL, timestamp TEXT NOT NULL, logical_role TEXT,
      binding_id TEXT, provider TEXT, model TEXT, effort TEXT, status TEXT, result TEXT,
      duration_ms INTEGER, retry_count INTEGER, fallback_count INTEGER, failure_class TEXT,
      input_tokens INTEGER, cached_input_tokens INTEGER, cache_write_tokens INTEGER, output_tokens INTEGER,
      reasoning_tokens INTEGER, total_tokens INTEGER, estimated_cost_usd REAL, actual_cost_usd REAL
    ) STRICT;

    CREATE TABLE artifacts(
      artifact_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, first_seen_timestamp TEXT NOT NULL,
      last_seen_timestamp TEXT NOT NULL, state TEXT NOT NULL, last_event_hash TEXT NOT NULL
    ) STRICT;
  `);

  db.prepare(`INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'run-1',
    'task-1',
    '2026-09-19T20:00:00.000Z',
    '2026-09-19T20:00:03.000Z',
    'PASSED',
    'skonyd/freehighlander-engineering-platform',
    25,
    'feat/test',
    'base',
    'head',
    'pr-review',
    '1.0.0',
    'wf-hash',
    1,
    3,
    1,
    'run.completed',
  );

  const rawEvent = {
    schemaVersion: 1,
    type: 'run.started',
    timestamp: '2026-09-19T20:00:00.000Z',
    runId: 'run-1',
    payload: {},
  };
  db.prepare(
    `INSERT INTO events(
      event_hash, schema_version, type, timestamp, run_id, event_json
    ) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run('event-1', 1, 'run.started', rawEvent.timestamp, 'run-1', JSON.stringify(rawEvent));

  const economyEvent = {
    schemaVersion: 1,
    type: 'economy.runtime.summary',
    timestamp: '2026-09-19T20:00:02.000Z',
    runId: 'run-1',
    payload: {
      mode: 'TOKEN_ECONOMY',
      optimizerBindingId: 'local-optimizer',
      optimizerModelId: 'local-model',
      remoteTokenTarget: 80,
      candidateRemoteInputTokens: 100,
      finalRemoteInputTokens: 60,
      remoteOutputTokens: 30,
      cachedInputTokens: 20,
      reductionStages: ['DETERMINISTIC_REDUCTION', 'REPOSITORY_JIT'],
      protectedContentCount: 2,
      localOptimizationDurationMs: 25,
      remoteTokenSavingRatio: 0.4,
      roleEligibility: [
        {
          logicalRole: 'context-optimizer',
          riskTier: 'NORMAL',
          eligible: true,
        },
      ],
      authority: 'NONE',
    },
  };
  db.prepare(
    `INSERT INTO events(
      event_hash, schema_version, type, timestamp, run_id, event_json
    ) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    'event-economy',
    1,
    'economy.runtime.summary',
    economyEvent.timestamp,
    'run-1',
    JSON.stringify(economyEvent),
  );

  db.prepare(
    `INSERT INTO model_calls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'event-model',
    'run-1',
    '2026-09-19T20:00:01.000Z',
    'test-reviewer',
    'opus-medium',
    'claude-cli',
    'opus',
    'medium',
    'PASS',
    'SUFFICIENT',
    1500,
    1,
    0,
    null,
    100,
    20,
    0,
    30,
    10,
    140,
    0.1,
    0.09,
  );

  db.prepare(`INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?)`).run(
    'artifact-1',
    'run-1',
    '2026-09-19T20:00:01.000Z',
    '2026-09-19T20:00:02.000Z',
    'CREATED',
    'event-model',
  );
  db.close();

  return {
    root,
    file,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

test('FH-KUIKA module mounts on the core dashboard and stays read-only', async () => {
  const data = await fixture();
  const server = createKuikaDashboardServer({ databasePath: data.file });

  try {
    const base = await listen(server);

    const kuika = await fetch(`${base}/modules/fh-kuika`);
    assert.equal(kuika.status, 200);
    const kuikaHtml = await kuika.text();
    assert.match(kuikaHtml, /<h1>FH-KUIKA<\/h1>/);
    assert.match(kuikaHtml, /Optional productization module/);
    assert.match(kuikaHtml, /\/api\/home/);
    assert.match(kuikaHtml, /Core runtime remains valid and usable/);
    assert.match(kuikaHtml, /href="\/modules\/fh-kuika\/workbench"/);
    assert.match(kuikaHtml, /href="\/modules\/fh-kuika\/build"/);
    assert.match(kuikaHtml, /href="\/modules\/fh-kuika\/integrate"/);
    assert.match(kuikaHtml, /href="\/modules\/fh-kuika\/knowledge"/);

    const workbench = await fetch(`${base}/modules/fh-kuika/workbench`);
    assert.equal(workbench.status, 200);
    const workbenchHtml = await workbench.text();
    assert.match(workbenchHtml, /AI Workbench/);
    assert.match(workbenchHtml, /data-mode="ASK"/);
    assert.match(workbenchHtml, /data-mode="EXECUTE"/);
    assert.match(workbenchHtml, /NO MODEL CALL ON SELECT/);
    assert.match(workbenchHtml, /\/api\/modules\/fh-kuika\/workbench\?mode=/);
    assert.equal(workbench.headers.get('x-freehighlander-mode'), 'read-only');

    const workbenchSnapshot = await (
      await fetch(`${base}/api/modules/fh-kuika/workbench?mode=REVIEW&evidenceId=evidence-1`)
    ).json();
    assert.equal(workbenchSnapshot.schemaVersion, 1);
    assert.equal(workbenchSnapshot.projectionAuthority, 'NONE');
    assert.equal(workbenchSnapshot.mode.mode, 'REVIEW');
    assert.equal(workbenchSnapshot.preflight.exactRevisionBound, true);
    assert.equal(workbenchSnapshot.preflight.canStartRequest, true);
    assert.ok(workbenchSnapshot.context.some((item) => item.kind === 'EXACT_REVISION'));
    assert.ok(workbenchSnapshot.context.some((item) => item.kind === 'EVIDENCE'));

    const reviewWithoutEvidence = await (
      await fetch(`${base}/api/modules/fh-kuika/workbench?mode=REVIEW`)
    ).json();
    assert.equal(reviewWithoutEvidence.preflight.canStartRequest, false);
    assert.match(reviewWithoutEvidence.preflight.blockedReason, /evidence reference/i);

    const executeSnapshot = await (
      await fetch(`${base}/api/modules/fh-kuika/workbench?mode=EXECUTE`)
    ).json();
    assert.equal(executeSnapshot.preflight.canStartRequest, false);
    assert.match(executeSnapshot.preflight.blockedReason, /SHADOW_ONLY/);

    const invalidWorkbenchMode = await fetch(`${base}/api/modules/fh-kuika/workbench?mode=INVALID`);
    assert.equal(invalidWorkbenchMode.status, 400);
    assert.equal((await invalidWorkbenchMode.json()).error, 'invalid_workbench_mode');

    assert.match(kuikaHtml, /href="\/modules\/fh-kuika\/operate"/);
    assert.equal(kuika.headers.get('x-freehighlander-mode'), 'read-only');

    for (const area of ['build', 'integrate', 'knowledge']) {
      const areaResponse = await fetch(`${base}/modules/fh-kuika/${area}`);
      assert.equal(areaResponse.status, 200);
      assert.equal(areaResponse.headers.get('x-freehighlander-mode'), 'read-only');
      const areaHtml = await areaResponse.text();
      assert.match(areaHtml, /FH-KUIKA/);
      assert.match(areaHtml, /aria-label="FH-KUIKA areas"/);
      assert.match(areaHtml, /invokes no model/);
    }

    const operate = await fetch(`${base}/modules/fh-kuika/operate`);
    assert.equal(operate.status, 200);
    const operateHtml = await operate.text();
    assert.match(operateHtml, /Explainable Operations/);
    assert.match(operateHtml, /\/api\/home/);
    assert.match(operateHtml, /\/api\/runs\?limit=20/);
    assert.match(operateHtml, /structured runtime errors/);
    assert.equal(operate.headers.get('x-freehighlander-mode'), 'read-only');

    const operateSnapshot = await (
      await fetch(`${base}/api/modules/fh-kuika/operate?limit=20`)
    ).json();
    assert.equal(operateSnapshot.schemaVersion, 1);
    assert.equal(operateSnapshot.projectionAuthority, 'NONE');
    assert.ok(Array.isArray(operateSnapshot.errors));
    assert.ok(Array.isArray(operateSnapshot.routing));

    const core = await fetch(`${base}/api/health`);
    assert.equal(core.status, 200);

    const denied = await fetch(`${base}/api/modules/fh-kuika/operate`, { method: 'POST' });
    assert.equal(denied.status, 405);
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await data.cleanup();
  }
});

test('FH-KUIKA operate API reports database_not_ready when the database is missing', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-kuika-dashboard-missing-'));
  const server = createKuikaDashboardServer({ databasePath: path.join(root, 'missing.sqlite') });

  try {
    const base = await listen(server);
    const operateSnapshot = await fetch(`${base}/api/modules/fh-kuika/operate`);
    assert.equal(operateSnapshot.status, 503);
    assert.equal((await operateSnapshot.json()).error, 'database_not_ready');
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(root, { recursive: true, force: true });
  }
});

test('core dashboard does not serve FH-KUIKA routes without the module', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-kuika-dashboard-core-only-'));
  const { createDashboardServer } = await import('@freehighlander/web');
  const server = createDashboardServer({ databasePath: path.join(root, 'missing.sqlite') });

  try {
    const base = await listen(server);
    assert.equal((await fetch(`${base}/modules/fh-kuika`)).status, 404);
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(root, { recursive: true, force: true });
  }
});
