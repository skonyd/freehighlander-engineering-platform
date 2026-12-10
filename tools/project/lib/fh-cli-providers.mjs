import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { parse as parseYaml } from 'yaml';

import { CliProviderAdapter } from '../../../packages/model-runtime/dist/index.js';

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EXECUTABLE = /^[A-Za-z0-9._-]+$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FLAG = /^-{1,2}[A-Za-z0-9][A-Za-z0-9-]*$/;
const strings = (value, label) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new Error(`${label} must be an array of strings`);
  }
  return value;
};

/**
 * Operator-owned registry of subscription CLIs usable as providers (`type: cli`, `cli: <id>`).
 * Workflows only name an entry; they can never choose an executable, flags or environment.
 */
export async function loadCliRegistry(root) {
  const file = path.join(root, '.freehighlander', 'cli-providers.yaml');
  let raw;
  try {
    raw = parseYaml(await readFile(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw new Error(`cli provider registry is unreadable: ${file}`);
  }
  if (!raw || typeof raw !== 'object' || raw.schema_version !== 1) {
    throw new Error('cli provider registry must be an object with schema_version: 1');
  }
  const registry = {};
  for (const [id, value] of Object.entries(raw.providers ?? {})) {
    if (!ID.test(id)) throw new Error(`cli provider id "${id}" is invalid`);
    if (!value || typeof value.executable !== 'string' || !EXECUTABLE.test(value.executable)) {
      throw new Error(`cli provider ${id}: executable must be a bare executable name`);
    }
    for (const flag of [value.model_flag, value.output_file_flag]) {
      if (flag !== undefined && !FLAG.test(flag)) {
        throw new Error(`cli provider ${id}: invalid flag "${flag}"`);
      }
    }
    const env = strings(value.env, `cli provider ${id}: env`);
    if (env.some((key) => !ENV_KEY.test(key)))
      throw new Error(`cli provider ${id}: invalid env key`);
    if (value.locality !== undefined && !['LOCAL', 'REMOTE'].includes(value.locality)) {
      throw new Error(`cli provider ${id}: locality must be LOCAL or REMOTE`);
    }
    if (
      value.format !== undefined &&
      !['text', 'claude-json', 'codex-jsonl', 'agy-stream-json'].includes(value.format)
    ) {
      throw new Error(
        `cli provider ${id}: format must be text, claude-json, codex-jsonl or agy-stream-json`,
      );
    }
    registry[id] = {
      ...(value.format ? { format: value.format } : {}),
      executable: value.executable,
      args: strings(value.args, `cli provider ${id}: args`),
      ...(value.worktree_write_args === undefined
        ? {}
        : {
            worktreeWriteArgs: strings(
              value.worktree_write_args,
              `cli provider ${id}: worktree_write_args`,
            ),
          }),
      ...(value.worktree_read_args === undefined
        ? {}
        : {
            worktreeReadArgs: strings(
              value.worktree_read_args,
              `cli provider ${id}: worktree_read_args`,
            ),
          }),
      trailingArgs: strings(value.trailing_args, `cli provider ${id}: trailing_args`),
      env: env.length > 0 ? env : ['PATH', 'HOME'],
      locality: value.locality ?? 'REMOTE',
      ...(value.model_flag ? { modelFlag: value.model_flag } : {}),
      ...(value.output_file_flag ? { outputFileFlag: value.output_file_flag } : {}),
    };
  }
  return registry;
}

export function cliProvider(id, definition, registry, env) {
  const entry = registry[definition.cli];
  if (!entry) {
    throw new Error(
      `provider ${id}: cli "${definition.cli}" is not in .freehighlander/cli-providers.yaml`,
    );
  }
  return {
    adapter: new CliProviderAdapter(id, {
      executable: entry.executable,
      args: entry.args,
      ...(entry.worktreeReadArgs ? { worktreeReadArgs: entry.worktreeReadArgs } : {}),
      ...(entry.worktreeWriteArgs ? { worktreeWriteArgs: entry.worktreeWriteArgs } : {}),
      trailingArgs: entry.trailingArgs,
      envAllowlist: entry.env,
      ...(entry.format ? { format: entry.format } : {}),
      env,
      ...(entry.modelFlag ? { modelFlag: entry.modelFlag } : {}),
      ...(entry.outputFileFlag ? { outputFileFlag: entry.outputFileFlag } : {}),
    }),
    remote: entry.locality === 'REMOTE',
  };
}
