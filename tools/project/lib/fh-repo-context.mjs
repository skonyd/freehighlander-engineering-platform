import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { parse as parseYaml } from 'yaml';

import { sha256Hex } from '../../../packages/runner/dist/index.js';
import { scanTextForSecrets, trackedEnvFileViolation } from './secret-scan.mjs';

const execFileAsync = promisify(execFile);
const MODES = new Set(['none', 'snapshot', 'worktree-read', 'worktree-write']);
const PROVIDER_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/;

export const DEFAULT_REPO_ACCESS = Object.freeze({
  defaultMode: 'none',
  providers: {},
  limits: {
    maxFiles: 40,
    maxFileBytes: 64 * 1024,
    workspaceMaxFiles: 5000,
    workspaceMaxFileBytes: 256 * 1024,
    workspaceMaxBytes: 50 * 1024 * 1024,
  },
  deny: ['.git/', '.freehighlander/', 'node_modules/', 'dist/'],
});

/**
 * Operator-owned repository access policy (`.freehighlander/repo-access.yaml`). Workflows can ask for
 * files; only this file decides which providers may receive them. Missing file = nothing is shared.
 */
export function parseRepoAccessPolicy(text) {
  const doc = parseYaml(text) ?? {};
  if (doc.schema_version !== 1) throw new Error('repo-access.yaml: schema_version must be 1');
  const defaultMode = String(doc.default?.mode ?? 'none');
  if (!MODES.has(defaultMode))
    throw new Error(
      'repo-access.yaml: default.mode must be none|snapshot|worktree-read|worktree-write',
    );
  const providers = {};
  for (const [key, value] of Object.entries(doc.providers ?? {})) {
    if (!PROVIDER_KEY.test(key)) throw new Error(`repo-access.yaml: invalid provider key "${key}"`);
    const mode = String(value?.mode ?? 'none');
    if (!MODES.has(mode)) {
      throw new Error(
        `repo-access.yaml: providers.${key}.mode must be none|snapshot|worktree-read|worktree-write`,
      );
    }
    providers[key] = mode;
  }
  const limits = { ...DEFAULT_REPO_ACCESS.limits };
  for (const key of Object.keys(doc.limits ?? {})) {
    if (!(key in limits)) throw new Error(`repo-access.yaml: unknown limit "${key}"`);
    const value = Number(doc.limits[key]);
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`repo-access.yaml: limits.${key} must be a positive integer`);
    }
    limits[key] = value;
  }
  // The built-in denies can be extended, never removed.
  const deny = [...new Set([...DEFAULT_REPO_ACCESS.deny, ...(doc.deny ?? []).map(String)])];
  return { defaultMode, providers, limits, deny };
}

export async function loadRepoAccessPolicy(root) {
  const file = path.join(root, '.freehighlander', 'repo-access.yaml');
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return DEFAULT_REPO_ACCESS;
    throw error;
  }
  return parseRepoAccessPolicy(text);
}

export const repoAccessFor = (policy) => (providerKey) =>
  policy.providers[providerKey] ?? policy.defaultMode;

const git = async (repo, args, options = {}) =>
  (
    await execFileAsync('git', ['-C', repo, ...args], {
      encoding: 'buffer',
      maxBuffer: 16 * 1024 * 1024,
      ...options,
    })
  ).stdout;

async function exportWorkspace({ repo, policy, writable }) {
  const revision = (await git(repo, ['rev-parse', '--verify', 'HEAD'])).toString('utf8').trim();
  const tracked = (await git(repo, ['ls-tree', '-r', '-z', '--name-only', 'HEAD']))
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .sort();
  const dir = await mkdtemp(path.join(tmpdir(), writable ? 'fh-repo-work-' : 'fh-repo-export-'));
  const manifest = [];
  const hashes = new Map();
  const left = new Set();
  let bytes = 0;
  let omitted = 0;
  try {
    for (const file of tracked) {
      if (manifest.length >= policy.limits.workspaceMaxFiles || isDenied(file, policy.deny)) {
        omitted += 1;
        left.add(file);
        continue;
      }
      const raw = await git(repo, ['cat-file', 'blob', `HEAD:${file}`]);
      if (
        raw.includes(0) ||
        raw.length > policy.limits.workspaceMaxFileBytes ||
        bytes + raw.length > policy.limits.workspaceMaxBytes ||
        scanTextForSecrets(raw.toString('utf8'), file).length > 0
      ) {
        omitted += 1;
        left.add(file);
        continue;
      }
      const target = path.join(dir, ...file.split('/'));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, raw);
      if (!writable) await chmod(target, 0o444).catch(() => undefined);
      bytes += raw.length;
      const hash = sha256Hex(raw.toString('utf8'));
      hashes.set(file, hash);
      manifest.push(`${file}\0${hash}`);
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  const handle = {
    dir,
    revision,
    treeHash: sha256Hex(manifest.join('\n')),
    files: manifest.length,
    bytes,
    omitted,
    release: () => rm(dir, { recursive: true, force: true, maxRetries: 3 }),
  };
  if (writable) {
    handle.collectChanges = () => collectChanges({ dir, hashes, left, policy });
  }
  return handle;
}

/** Walks the scratch copy and returns the added/changed files as a `changes` JSON document. */
async function collectChanges({ dir, hashes, left, policy }) {
  const files = [];
  const seen = new Set();
  const walk = async (relative) => {
    for (const entry of await readdir(path.join(dir, relative), { withFileTypes: true })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      const info = await lstat(path.join(dir, rel));
      if (info.isSymbolicLink()) throw new Error(`symlink "${rel}" is not accepted`);
      if (info.isDirectory()) {
        await walk(rel);
        continue;
      }
      if (!info.isFile()) throw new Error(`"${rel}" is not a regular file`);
      seen.add(rel);
      const raw = await readFile(path.join(dir, rel));
      const hash = sha256Hex(raw.toString('utf8'));
      if (hashes.get(rel) === hash) continue;
      if (hashes.has(rel)) {
        // an edit of an exported file
      } else if (isDenied(rel, policy.deny) || left.has(rel)) {
        throw new Error(`"${rel}" is a protected path and cannot be written`);
      }
      if (raw.includes(0)) throw new Error(`"${rel}" is binary`);
      if (raw.length > policy.limits.workspaceMaxFileBytes)
        throw new Error(`"${rel}" is too large`);
      if (scanTextForSecrets(raw.toString('utf8'), rel).length > 0) {
        throw new Error(`"${rel}" looks like it contains a secret`);
      }
      files.push({ path: rel, content: raw.toString('utf8') });
    }
  };
  await walk('');
  const deleted = [...hashes.keys()].filter((file) => !seen.has(file));
  if (deleted.length > 0) {
    throw new Error(
      `deleting files is not supported (${deleted.length}: ${deleted.slice(0, 3).join(', ')})`,
    );
  }
  if (files.length === 0) throw new Error('no files were added or changed');
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  return JSON.stringify({
    summary: `Edits made in an isolated scratch copy: ${files.length} file(s) added or changed.`,
    files,
  });
}

function isDenied(file, deny) {
  const normalized = file.replaceAll('\\', '/');
  const base = normalized.split('/').pop();
  if (trackedEnvFileViolation(normalized)) return true;
  if (/\.(pem|key|p12|pfx|jks)$/i.test(base) || /^id_(rsa|dsa|ecdsa|ed25519)/.test(base))
    return true;
  return deny.some((entry) =>
    entry.endsWith('/')
      ? normalized.startsWith(entry) || normalized.includes(`/${entry}`)
      : normalized === entry || base === entry,
  );
}

/**
 * Reads repository files from the committed `HEAD` (not the working tree), so the model always sees a
 * reproducible revision, and never anything outside the repository. Binary, oversized, denied and
 * secret-looking files are left out and reported as omitted rather than redacted.
 */
export function createRepoContextPort({ repo, policy }) {
  return {
    /**
     * Exports the filtered committed tree into a private temp directory for a provider's own read-only
     * tools. Same filters as snapshots (denied paths, secret patterns, binaries, size caps), so nothing
     * the snapshot would refuse can be read this way either; no `.git`, files made read-only.
     */
    openReadOnlyWorkspace: () => exportWorkspace({ repo, policy, writable: false }),

    /**
     * Same filtered export, but editable: what the tool adds or changes is collected as a `changes`
     * document (`collectChanges`). Nothing is ever written back to the repository by this port.
     */
    openWritableWorkspace: () => exportWorkspace({ repo, policy, writable: true }),

    async read({ paths, maxBytes }) {
      const revision = (await git(repo, ['rev-parse', '--verify', 'HEAD'])).toString('utf8').trim();
      const tracked = (await git(repo, ['ls-tree', '-r', '-z', '--name-only', 'HEAD']))
        .toString('utf8')
        .split('\0')
        .filter(Boolean);
      const trackedSet = new Set(tracked);

      const wanted = [];
      const omitted = [];
      for (const requested of paths) {
        if (requested.endsWith('/')) {
          const members = tracked.filter((file) => file.startsWith(requested)).sort();
          if (members.length === 0) omitted.push({ path: requested, reason: 'not_found' });
          wanted.push(...members);
        } else if (trackedSet.has(requested)) {
          wanted.push(requested);
        } else {
          omitted.push({ path: requested, reason: 'not_found' });
        }
      }

      const files = [];
      let bytes = 0;
      for (const file of [...new Set(wanted)]) {
        if (isDenied(file, policy.deny)) {
          omitted.push({ path: file, reason: 'denied_path' });
          continue;
        }
        if (files.length >= policy.limits.maxFiles) {
          omitted.push({ path: file, reason: 'budget' });
          continue;
        }
        const raw = await git(repo, ['cat-file', 'blob', `HEAD:${file}`]);
        if (raw.includes(0)) {
          omitted.push({ path: file, reason: 'binary' });
          continue;
        }
        if (raw.length > policy.limits.maxFileBytes) {
          omitted.push({ path: file, reason: 'too_large' });
          continue;
        }
        const content = raw.toString('utf8');
        if (scanTextForSecrets(content, file).length > 0) {
          omitted.push({ path: file, reason: 'secret_pattern' });
          continue;
        }
        if (bytes + raw.length > maxBytes) {
          omitted.push({ path: file, reason: 'budget' });
          continue;
        }
        bytes += raw.length;
        files.push({ path: file, content, sha256: sha256Hex(content), bytes: raw.length });
      }
      return { revision, files, omitted, bytes };
    },
  };
}
