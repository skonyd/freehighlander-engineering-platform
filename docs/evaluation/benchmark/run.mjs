#!/usr/bin/env node
// Reproducible benchmark: fixed tasks x modes (claude | codex | fh). Real models, real quota.
//   node docs/evaluation/benchmark/run.mjs [--tasks a,b] [--modes claude,codex,fh] [--out results/<name>.json]
// Correctness = the task's hidden tests pass on the produced tree (the model never sees them).
import { spawn, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
// Shell-less spawn cannot run .cmd shims: point at the real executables (and put their dirs on PATH for `fh`).
const CLAUDE = process.env.FH_BENCH_CLAUDE ?? 'claude';
const CODEX = process.env.FH_BENCH_CODEX ?? 'codex';
const modes = opt('modes', 'claude,codex,fh').split(',');
const timeoutMs = Number(opt('timeout', '900000'));

function run(cmd, argv, { cwd, input, timeout = timeoutMs, env } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, argv, { cwd, env: env ?? process.env, windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out, err: String(e), ms: Date.now() - started });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err, ms: Date.now() - started });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

const PROMPT = (task) =>
  `${task}\n\nWork in the current directory. Edit files directly. Do not touch tests/hidden*. Finish when the work is done.`;

async function prepare(taskDir) {
  const dir = await mkdtemp(path.join(tmpdir(), 'fh-bench-'));
  await cp(path.join(taskDir, 'seed'), dir, { recursive: true });
  for (const c of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=b', '-c', 'user.email=b@x', 'commit', '-qm', 'seed']]) {
    spawnSync('git', c, { cwd: dir });
  }
  return dir;
}

async function grade(dir, taskDir) {
  await cp(path.join(taskDir, 'hidden', 'hidden.test.mjs'), path.join(dir, 'tests', 'hidden.test.mjs'));
  const r = await run('node', ['--test'], { cwd: dir, timeout: 120000 });
  const own = (await readdir(path.join(dir, 'tests'))).filter((f) => f !== 'hidden.test.mjs');
  return { passed: r.code === 0, ownTestFiles: own.length };
}

async function modeClaude(dir, task) {
  const r = await run(CLAUDE, [
    '-p', PROMPT(task), '--output-format', 'json', '--no-session-persistence',
    '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Edit,Write,Glob,Grep,Bash(node --test:*)',
  ], { cwd: dir });
  let j = {};
  try { j = JSON.parse(r.out); } catch { /* keep empty */ }
  const u = j.usage ?? {};
  const tokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);
  return { ms: r.ms, tokens, outputTokens: u.output_tokens ?? 0, costUsd: j.total_cost_usd ?? null, turns: j.num_turns ?? null, error: j.is_error ? String(j.result).slice(0, 200) : r.code === 0 ? undefined : r.err.slice(0, 200) };
}

async function modeCodex(dir, task) {
  const r = await run(CODEX, ['exec', '--sandbox', 'workspace-write', '--skip-git-repo-check', '--ephemeral', '--color', 'never', '--json', '-'], { cwd: dir, input: PROMPT(task) });
  let tokens = 0;
  let out = 0;
  for (const line of r.out.split('\n')) {
    try {
      const e = JSON.parse(line);
      if (e.type === 'turn.completed' && e.usage) {
        tokens += (e.usage.input_tokens ?? 0) + (e.usage.output_tokens ?? 0);
        out += e.usage.output_tokens ?? 0;
      }
    } catch { /* not json */ }
  }
  return { ms: r.ms, tokens, outputTokens: out, error: r.code === 0 ? undefined : r.err.slice(0, 200) };
}

const FH_WORKFLOW = `id: bench-fh
version: 1.0.0
classification: PUBLIC
riskTier: NORMAL
budget:
  run: { maxModelCalls: 10, maxTokens: 600000, maxWallClockMs: 1500000 }
providers:
  claude-sub: { type: cli, cli: claude-code }
  codex-sub: { type: cli, cli: codex }
bindings:
  planner-claude: { provider: claude-sub, model: default }
  coder-codex: { provider: codex-sub, model: default }
  reviewer-claude: { provider: claude-sub, model: default }
roles:
  planner:
    bindings: [planner-claude]
    instructions: Read the task and the repository and write a concise numbered plan. Name files and tests. No code.
    timeoutMs: 300000
  coder:
    bindings: [coder-codex]
    instructions: Implement the plan by editing or creating files in your working directory. Touch only what the plan requires. Reply with a short summary.
    output: { type: changes, repairAttempts: 2 }
    timeoutMs: 600000
  reviewer:
    bindings: [reviewer-claude]
    instructions: Review the diff against the plan and the test output. PASS only if correct, minimal and tested; otherwise FAIL with reasons.
    output: { type: verdict, repairAttempts: 1 }
    timeoutMs: 300000
nodes:
  - { id: plan, kind: MODEL, role: planner, repoContext: { mode: worktree-read } }
  - { id: code, kind: MODEL, role: coder, repoContext: { mode: worktree-write } }
  - { id: apply, kind: COMMAND, command: { action: apply-changes, from: code } }
  - { id: test, kind: COMMAND, command: { action: run, id: test, timeoutMs: 120000 } }
  - { id: diff, kind: COMMAND, command: { action: diff } }
  - { id: review, kind: MODEL, role: reviewer, repoContext: { mode: worktree-read } }
edges:
  - { from: plan, to: code }
  - { from: code, to: apply }
  - { from: apply, to: test }
  - { from: test, to: diff }
  - { from: diff, to: review }
  - { from: test, to: review }
`;
const FH_COMMANDS = `schema_version: 1
commands:
  test: { executable: node, args: [--test] }
inherited_env: [PATH]
change_budget:
  forbiddenPathPrefixes: [.git/, .github/, .freehighlander/, node_modules/]
  maxChangedFiles: 20
  maxAddedLines: 2000
  maxDeletedLines: 2000
  allowBinary: false
  allowGenerated: false
`;

async function modeFh(dir, task) {
  const meta = await mkdtemp(path.join(tmpdir(), 'fh-bench-meta-'));
  const wf = path.join(meta, 'wf.yaml');
  const cmds = path.join(meta, 'commands.yaml');
  await writeFile(wf, FH_WORKFLOW);
  await writeFile(cmds, FH_COMMANDS);
  const fh = path.join(root, 'tools', 'fh.mjs');
  const r = await run('node', [fh, 'run', wf, '--task', PROMPT(task), '--repo', dir, '--commands', cmds, '--json'], { cwd: root, timeout: 1800000 });
  let j = {};
  try { j = JSON.parse(r.out.slice(r.out.indexOf('{'))); } catch { /* keep empty */ }
  const result = { ms: r.ms, status: j.status, runId: j.runId, interventions: 0 };
  if (j.runId) {
    const rep = await run('node', [fh, 'run', 'report', j.runId, '--json'], { cwd: root, timeout: 60000 });
    try { const x = JSON.parse(rep.out); result.tokens = x.totalTokens; result.modelCalls = x.modelCalls; } catch { /* none */ }
    const patch = path.join(meta, 'out.patch');
    const ex = await run('node', [fh, 'run', 'export-patch', j.runId, '--out', patch], { cwd: root, timeout: 60000 });
    if (ex.code === 0) {
      const ap = spawnSync('git', ['apply', '--whitespace=nowarn', patch], { cwd: dir });
      result.patchApplied = ap.status === 0;
    }
  }
  if (j.status !== 'COMPLETED') result.error = `${j.status ?? 'no result'} ${r.err.slice(0, 160)}`;
  await rm(meta, { recursive: true, force: true });
  return result;
}

const impl = { claude: modeClaude, codex: modeCodex, fh: modeFh };
const tasksRoot = path.join(here, 'tasks');
const wanted = opt('tasks', (await readdir(tasksRoot)).join(',')).split(',');
const rows = [];
for (const id of wanted) {
  const taskDir = path.join(tasksRoot, id);
  const task = (await readFile(path.join(taskDir, 'task.md'), 'utf8')).trim();
  for (const mode of modes) {
    const dir = await prepare(taskDir);
    console.error(`[bench] ${id} / ${mode}`);
    let row;
    try {
      row = await impl[mode](dir, task);
      row = { ...row, ...(await grade(dir, taskDir)) };
    } catch (e) {
      row = { error: String(e).slice(0, 200), passed: false };
    }
    rows.push({ task: id, mode, ...row });
    console.error(`        passed=${row.passed} tokens=${row.tokens ?? '?'} ms=${row.ms ?? '?'}${row.error ? ` error=${row.error}` : ''}`);
    await rm(dir, { recursive: true, force: true });
  }
}
const out = opt('out', path.join(here, 'results', `run-${new Date().toISOString().slice(0, 10)}.json`));
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, `${JSON.stringify({ date: new Date().toISOString(), rows }, null, 2)}\n`);
const table = ['| task | mode | passed | tokens | sec | note |', '|---|---|---|---|---|---|'];
for (const r of rows) table.push(`| ${r.task} | ${r.mode} | ${r.passed ? 'yes' : 'NO'} | ${r.tokens ?? '?'} | ${Math.round((r.ms ?? 0) / 1000)} | ${r.error ?? ''} |`);
console.log(table.join('\n'));
