import { createHash, sign, verify } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { parseDocument } from 'yaml';

import { approverHome, loadKey, loadTrust, promptPassphrase } from './fh-approver.mjs';
import { loadRepoAccessPolicy, parseRepoAccessPolicy, repoAccessFor } from './fh-repo-context.mjs';

export const REPO_ACCESS_USAGE = `usage: fh repo-access show
       fh repo-access set <provider key> <none|snapshot|worktree-read|worktree-write> --by <approver id> --reason "<why, 10+ chars>"
       fh repo-access log

Operator policy for what repository content a provider's models may receive (.freehighlander/repo-access.yaml).
\`set\` is a human decision: it is signed by an approver and appended to a hash-chained audit log
(.freehighlander/repo-access.audit.jsonl). Commit both files so the change is reviewed.`;

const MODES = ['none', 'snapshot', 'worktree-read', 'worktree-write'];
const policyFile = (root) => path.join(root, '.freehighlander', 'repo-access.yaml');
const auditFile = (root) => path.join(root, '.freehighlander', 'repo-access.audit.jsonl');
const sha = (text) => createHash('sha256').update(text).digest('hex');

export function parseRepoAccessArgs(argv) {
  const [command, ...rest] = argv;
  if (!['show', 'set', 'log'].includes(command)) {
    throw new Error(`unknown repo-access command\n${REPO_ACCESS_USAGE}`);
  }
  const parsed = { command };
  const positional = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--by' || arg === '--reason') {
      const value = rest[(index += 1)];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      parsed[arg.slice(2)] = value;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option ${arg}\n${REPO_ACCESS_USAGE}`);
    } else positional.push(arg);
  }
  if (command === 'set') {
    if (positional.length !== 2)
      throw new Error(`provider key and mode are required\n${REPO_ACCESS_USAGE}`);
    [parsed.provider, parsed.mode] = positional;
    if (!MODES.includes(parsed.mode)) throw new Error(`mode must be ${MODES.join('|')}`);
    if (!parsed.by) throw new Error(`--by <approver id> is required\n${REPO_ACCESS_USAGE}`);
    if (!parsed.reason || parsed.reason.trim().length < 10) {
      throw new Error('--reason must be at least 10 characters');
    }
  } else if (positional.length > 0) throw new Error(`unexpected arguments\n${REPO_ACCESS_USAGE}`);
  return parsed;
}

const recordMessage = (r) =>
  Buffer.from(
    `fh-repo-access-v1\n${r.seq}\n${r.prev}\n${r.provider}\n${r.from}\n${r.to}\n${sha(r.reason)}\n${r.approverId}\n${r.at}`,
    'utf8',
  );

async function readLog(root) {
  try {
    const text = await readFile(auditFile(root), 'utf8');
    return text
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw new Error('repo-access audit log is unreadable');
  }
}

/** Verifies chain order, links and signatures against the (revocation-aware) trust store. */
export async function verifyRepoAccessLog(root) {
  const trust = await loadTrust(root);
  const records = await readLog(root);
  let prev = 'genesis';
  return records.map((record, index) => {
    let status = 'VALID';
    try {
      const key = trust.trusted.get(record.approverId);
      if (!key) status = 'UNTRUSTED';
      else if (record.seq !== index + 1 || record.prev !== prev) status = 'BROKEN_CHAIN';
      else if (!verify(null, recordMessage(record), key, Buffer.from(record.signature, 'base64'))) {
        status = 'INVALID';
      }
    } catch {
      status = 'INVALID';
    }
    prev = sha(JSON.stringify(record));
    return { ...record, status };
  });
}

export async function executeRepoAccessSet({
  parsed,
  root,
  env = process.env,
  readPassphrase = promptPassphrase,
}) {
  const trust = await loadTrust(root);
  if (!trust.trusted.has(parsed.by)) {
    throw new Error(`approver ${parsed.by} is not trusted (see: fh approver list)`);
  }
  const existing = await verifyRepoAccessLog(root);
  if (existing.some((r) => r.status !== 'VALID')) {
    throw new Error('repo-access audit log does not verify; fix it before changing the policy');
  }
  let text = '';
  try {
    text = await readFile(policyFile(root), 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const doc = parseDocument(text || 'schema_version: 1\n');
  const from = repoAccessFor(parseRepoAccessPolicy(text || 'schema_version: 1\n'))(parsed.provider);
  doc.setIn(['providers', parsed.provider, 'mode'], parsed.mode);
  const next = String(doc);
  parseRepoAccessPolicy(next); // validates the provider key and mode before anything is written

  const privateKey = await loadKey(
    approverHome(env),
    parsed.by,
    readPassphrase,
    'Passphrase for approver',
  );
  const last = existing.at(-1);
  const base = {
    seq: existing.length + 1,
    prev: last ? sha(JSON.stringify(stripStatus(last))) : 'genesis',
    provider: parsed.provider,
    from,
    to: parsed.mode,
    reason: parsed.reason.trim(),
    approverId: parsed.by,
    at: new Date().toISOString(),
  };
  const record = {
    ...base,
    signature: sign(null, recordMessage(base), privateKey).toString('base64'),
  };
  await mkdir(path.dirname(policyFile(root)), { recursive: true });
  const temporary = `${policyFile(root)}.${process.pid}.tmp`;
  await writeFile(temporary, next, 'utf8');
  await rename(temporary, policyFile(root));
  await appendFile(auditFile(root), `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

const stripStatus = ({ status: _status, ...record }) => record;

export async function executeRepoAccessShow({ root }) {
  const policy = await loadRepoAccessPolicy(root);
  return { policy, log: await verifyRepoAccessLog(root) };
}

export function formatRepoAccessShow({ policy, log }) {
  const rows = Object.entries(policy.providers).map(([key, mode]) => `  ${key.padEnd(20)} ${mode}`);
  const bad = log.filter((r) => r.status !== 'VALID').length;
  return [
    `default: ${policy.defaultMode}`,
    'providers:',
    ...(rows.length > 0 ? rows : ['  (none)']),
    `audit log: ${log.length} change(s)${bad > 0 ? `, ${bad} DO NOT VERIFY` : ', all verify'}`,
  ].join('\n');
}

export const formatRepoAccessLog = (log) =>
  log.length === 0
    ? 'no recorded changes'
    : log
        .map(
          (r) =>
            `${r.seq}  ${r.status.padEnd(12)} ${r.at}  ${r.provider}: ${r.from} -> ${r.to}  by ${r.approverId}  "${r.reason}"`,
        )
        .join('\n');

export const formatRepoAccessSet = (r) =>
  `repo-access ${r.provider}: ${r.from} -> ${r.to} (signed by ${r.approverId}); commit .freehighlander/repo-access.yaml and repo-access.audit.jsonl`;
