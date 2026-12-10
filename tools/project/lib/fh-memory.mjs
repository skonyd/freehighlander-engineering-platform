import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  MAX_MEMORY_ENTRIES,
  createMemoryEntry,
  createMemoryRemoval,
  verifyMemoryStore,
} from '../../../packages/runner/dist/index.js';
import { approverHome, loadKey, loadTrust, promptPassphrase } from './fh-approver.mjs';

export const MEMORY_USAGE = `usage: fh memory add --tag <tag> --by <approver id> (--text "<fact>" | --file <path>)
       fh memory list [--tag <tag>]
       fh memory remove <entry id> --by <approver id>

Shared project memory: facts/conventions agents may read (workflow nodes opt in with \`memory: { tags: [...] }\`).
Entries are signed by an approver (passphrase on a terminal); models can read memory but never write it.
Commit .freehighlander/memory/entries.json so additions and removals are reviewed.`;

export const memoryFile = (root) => path.join(root, '.freehighlander', 'memory', 'entries.json');

export function parseMemoryArgs(argv) {
  const [command, ...rest] = argv;
  if (!['add', 'list', 'remove'].includes(command)) {
    throw new Error(`unknown memory command\n${MEMORY_USAGE}`);
  }
  const parsed = { command };
  const positional = [];
  const valued =
    command === 'add'
      ? ['--tag', '--by', '--text', '--file']
      : command === 'list'
        ? ['--tag']
        : ['--by'];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (valued.includes(arg)) {
      const value = rest[(index += 1)];
      if (value === undefined || (value.startsWith('--') && arg !== '--text')) {
        throw new Error(`${arg} requires a value`);
      }
      parsed[arg.slice(2)] = value;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option ${arg}\n${MEMORY_USAGE}`);
    } else {
      positional.push(arg);
    }
  }
  if (command === 'add') {
    if (!parsed.tag) throw new Error(`--tag is required\n${MEMORY_USAGE}`);
    if (!parsed.by) throw new Error(`--by <approver id> is required\n${MEMORY_USAGE}`);
    if ((parsed.text === undefined) === (parsed.file === undefined)) {
      throw new Error(`give exactly one of --text or --file\n${MEMORY_USAGE}`);
    }
    if (positional.length > 0) throw new Error(`unexpected arguments\n${MEMORY_USAGE}`);
  } else if (command === 'remove') {
    if (positional.length !== 1) throw new Error(`entry id is required\n${MEMORY_USAGE}`);
    if (!parsed.by) throw new Error(`--by <approver id> is required\n${MEMORY_USAGE}`);
    parsed.id = positional[0];
  } else if (positional.length > 0) {
    throw new Error(`unexpected arguments\n${MEMORY_USAGE}`);
  }
  return parsed;
}

export async function readMemoryStore(root) {
  try {
    return JSON.parse(await readFile(memoryFile(root), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return { schemaVersion: 1, entries: [] };
    throw new Error('memory store is unreadable (.freehighlander/memory/entries.json)');
  }
}

async function writeMemoryStore(root, store) {
  await mkdir(path.dirname(memoryFile(root)), { recursive: true });
  const temporary = `${memoryFile(root)}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  await rename(temporary, memoryFile(root));
}

/** The runner's MemoryPort: only entries that verify against the (revocation-aware) trust store. */
export async function createMemoryPort({ root }) {
  const trust = await loadTrust(root);
  const verification = verifyMemoryStore(await readMemoryStore(root), trust.trusted);
  return { entries: async () => verification.views, verification };
}

async function signerFor({ by, root, env, readPassphrase }) {
  const trust = await loadTrust(root);
  if (!trust.trusted.has(by))
    throw new Error(`approver ${by} is not trusted (see: fh approver list)`);
  return loadKey(approverHome(env), by, readPassphrase, 'Passphrase for approver');
}

export async function executeMemoryAdd({
  parsed,
  root,
  env = process.env,
  readPassphrase = promptPassphrase,
}) {
  const store = await readMemoryStore(root);
  if (store.entries.length >= MAX_MEMORY_ENTRIES) {
    throw new Error(`memory is full (${MAX_MEMORY_ENTRIES} entries); remove some first`);
  }
  const text = parsed.file ? await readFile(path.resolve(root, parsed.file), 'utf8') : parsed.text;
  const privateKey = await signerFor({ by: parsed.by, root, env, readPassphrase });
  const entry = createMemoryEntry(privateKey, { tag: parsed.tag, text, approverId: parsed.by });
  await writeMemoryStore(root, { ...store, entries: [...store.entries, entry] });
  return entry;
}

export async function executeMemoryRemove({
  parsed,
  root,
  env = process.env,
  readPassphrase = promptPassphrase,
}) {
  const store = await readMemoryStore(root);
  if (!store.entries.some((entry) => entry.id === parsed.id)) {
    throw new Error(`memory entry ${parsed.id} not found`);
  }
  const privateKey = await signerFor({ by: parsed.by, root, env, readPassphrase });
  const removal = createMemoryRemoval(privateKey, { id: parsed.id, approverId: parsed.by });
  await writeMemoryStore(root, { ...store, removals: [...(store.removals ?? []), removal] });
  return removal;
}

export async function executeMemoryList({ parsed, root }) {
  const trust = await loadTrust(root);
  const store = await readMemoryStore(root);
  const verification = verifyMemoryStore(store, trust.trusted);
  return store.entries
    .filter((entry) => !parsed.tag || entry.tag === parsed.tag)
    .map((entry) => ({
      id: entry.id,
      tag: entry.tag,
      approverId: entry.approverId,
      signedAt: entry.signedAt,
      status: verification.statuses[entry.id] ?? 'INVALID',
      preview: String(entry.text ?? '')
        .replace(/\s+/g, ' ')
        .slice(0, 70),
    }));
}

export function formatMemoryList(rows) {
  if (rows.length === 0) return 'no memory entries';
  return rows
    .map(
      (row) =>
        `${row.id}  ${row.status.padEnd(9)} ${row.tag.padEnd(16)} ${row.approverId.padEnd(12)} ${row.preview}`,
    )
    .join('\n');
}
