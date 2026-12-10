import assert from 'node:assert/strict';
import test from 'node:test';

import { hintFor, hintsFor } from '../lib/fh-check-hints.mjs';

// Every message below is produced by `fh run check`; the hint must name the concrete next step.
const CASES = [
  [
    'provider x: cli "foo" is not in .freehighlander/cli-providers.yaml',
    /"foo" entry under providers/,
  ],
  ['provider x: set MY_KEY (or FH_PROVIDER_API_KEY)', /\$env:MY_KEY=.*export MY_KEY=/],
  ['provider x: egress denied for INTERNAL data — remote provider', /--allow-remote-egress --by/],
  ['provider x health check failed: down', /--version/],
  ['provider x health check errored', /fh run circuits/],
  [
    'node t: command "install" is not in the command registry',
    /register "install" in .freehighlander\/commands.yaml/,
  ],
  ['--repo /nope is not a git repository with a commit', /--repo <path>/],
  [
    'target repository has uncommitted changes; the worktree starts from HEAD and will not include them',
    /commit or stash/,
  ],
  [
    'human node approve does not directly include the diff evidence of node d: add { from: d, to: approve }',
    /add the edge/,
  ],
  [
    'the workflow can require a human decision but no trusted approver exists (run: fh approver init --id <name>)',
    /fh approver init --id <name>/,
  ],
  [
    'the approver trust store is not committed to git: commit .freehighlander/approvers.json so its root is pinned',
    /git add .freehighlander\/approvers.json/,
  ],
  ['approver trust store: bad entry', /fh approver list/],
  ['node n: no verified memory entries for tag "style"', /fh memory add --tag style/],
  ['2 memory entries are untrusted or invalid and will be ignored', /fh memory list/],
  [
    'node n: provider "codex" may not receive worktree-write repository access (set providers.codex.mode: worktree-write in .freehighlander/repo-access.yaml)',
    /fh repo-access set codex worktree-write --by/,
  ],
  [
    'node n: provider "codex" has no worktree_write_args profile in .freehighlander/cli-providers.yaml',
    /worktree_write_args to that cli entry.*read\/edit/,
  ],
  [
    'node n: provider "codex" has no worktree_read_args profile in .freehighlander/cli-providers.yaml',
    /worktree_read_args to that cli entry/,
  ],
  [
    'node n: worktree-write needs the role to declare output: { type: changes }',
    /output: \{ type: changes \}/,
  ],
  ['provider codex circuit is OPEN (cooling down)', /fh run circuits --reset <provider id>/],
  ['circuit state file is unreadable (see: fh run circuits)', /circuits.json/],
  ['no run budget configured (budget.run): spend is unbounded', /maxTokens/],
  [
    'roles with a direct `model` use the CLI default provider (--provider, default: mock)',
    /bindings/,
  ],
];

test('every check message with a known remedy gets a concrete hint', () => {
  for (const [message, expected] of CASES) {
    assert.match(hintFor(message) ?? '', expected, message);
  }
});

test('unknown messages have no hint and hintsFor keeps message/hint pairs', () => {
  assert.equal(hintFor('something unrelated'), undefined);
  assert.deepEqual(hintsFor(['something unrelated']), []);
  const pairs = hintsFor(['no run budget configured (budget.run): spend is unbounded', 'x']);
  assert.equal(pairs.length, 1);
  assert.match(pairs[0].message, /no run budget/);
});
