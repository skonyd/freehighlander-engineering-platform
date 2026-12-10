import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import * as web from '../../../apps/web/dist/index.js';
import { createRepoAccessModule } from '../lib/fh-dashboard.mjs';

test('the repo-access module serves a read-only, escaped view of the policy', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-dash-'));
  await mkdir(path.join(root, '.freehighlander'), { recursive: true });
  await writeFile(
    path.join(root, '.freehighlander', 'repo-access.yaml'),
    'schema_version: 1\nproviders:\n  codex: { mode: worktree-read }\n  claude-code: { mode: snapshot }\n',
  );
  const server = await web.startDashboardServer({
    port: 0,
    databasePath: path.join(root, 'none.sqlite'),
    modules: [createRepoAccessModule({ root, web })],
  });
  try {
    const api = await fetch(`${server.url}/api/repo-access`);
    assert.equal(api.status, 200);
    const view = await api.json();
    assert.equal(view.providers.codex, 'worktree-read');
    assert.deepEqual(view.changes, []);
    const page = await (await fetch(`${server.url}/repo-access`)).text();
    assert.match(page, /worktree-read/);
    assert.match(page, /read-only/);
    const post = await fetch(`${server.url}/api/repo-access`, { method: 'POST' });
    assert.equal(post.status, 405, 'the dashboard stays read-only');
    const head = await fetch(`${server.url}/repo-access`, { method: 'HEAD' });
    assert.equal(head.status, 200);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
