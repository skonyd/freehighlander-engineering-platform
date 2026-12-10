import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { parse as parseYaml } from 'yaml';

const HOUR_MS = 3_600_000;
const KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const LIMIT_KEYS = {
  max_tokens: 'maxTokens',
  max_calls: 'maxModelCalls',
  max_cost_usd: 'maxCostUsd',
};

export const projectBudgetFile = (root) =>
  path.join(root, '.freehighlander', 'project-budget.yaml');
export const usageFile = (root) => path.join(root, '.freehighlander', 'runtime', 'usage.jsonl');

function limitsOf(value, label) {
  if (!value || typeof value !== 'object') throw new Error(`${label} must be an object`);
  const limits = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!LIMIT_KEYS[key]) throw new Error(`${label} has unknown key "${key}"`);
    if (typeof entry !== 'number' || !Number.isFinite(entry) || entry <= 0) {
      throw new Error(`${label}.${key} must be a positive number`);
    }
    limits[LIMIT_KEYS[key]] = entry;
  }
  return limits;
}

/**
 * Operator-owned limits across runs in a rolling window, e.g. keep a subscription's quota in check.
 * Keys are the cli registry id for `type: cli` providers (codex, claude-code, …), else the provider id.
 */
export async function loadProjectBudget(root) {
  let raw;
  try {
    raw = parseYaml(await readFile(projectBudgetFile(root), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw new Error(`project budget is unreadable: ${projectBudgetFile(root)}`);
  }
  if (!raw || typeof raw !== 'object' || raw.schema_version !== 1) {
    throw new Error('project budget must be an object with schema_version: 1');
  }
  const windowHours = raw.window_hours ?? 24;
  if (typeof windowHours !== 'number' || windowHours < 1 || windowHours > 24 * 31) {
    throw new Error('project budget window_hours must be between 1 and 744');
  }
  const providers = {};
  for (const [id, value] of Object.entries(raw.providers ?? {})) {
    if (!KEY.test(id)) throw new Error(`project budget provider key "${id}" is invalid`);
    providers[id] = limitsOf(value, `project budget providers.${id}`);
  }
  return {
    windowMs: windowHours * HOUR_MS,
    total: raw.total === undefined ? {} : limitsOf(raw.total, 'project budget total'),
    providers,
  };
}

export const usageKey = (spec, providerId) => {
  const definition = spec.providers[providerId];
  return definition?.type === 'cli' ? definition.cli : providerId;
};

/** Cumulative per-run records; the latest record of a run wins. Corrupt lines are skipped. */
export async function readUsage(root) {
  let text;
  try {
    text = await readFile(usageFile(root), 'utf8');
  } catch {
    return [];
  }
  const latest = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (typeof record.runId === 'string' && typeof record.at === 'string') {
        latest.set(record.runId, record);
      }
    } catch {
      // ignore a torn line
    }
  }
  return [...latest.values()];
}

const add = (total, bucket) => ({
  tokens: total.tokens + (bucket?.tokens ?? 0),
  calls: total.calls + (bucket?.calls ?? 0),
  costUsd: total.costUsd + (bucket?.costUsd ?? 0),
});
const zero = () => ({ tokens: 0, calls: 0, costUsd: 0 });

export function usageInWindow(records, windowMs, nowMs) {
  const byKey = {};
  let total = zero();
  for (const record of records) {
    if (nowMs - Date.parse(record.at) > windowMs) continue;
    total = add(total, record.total);
    for (const [key, bucket] of Object.entries(record.byProvider ?? {})) {
      byKey[key] = add(byKey[key] ?? zero(), bucket);
    }
  }
  return { total, byKey };
}

const toRunLimits = (limit, used) => {
  const out = {};
  for (const [unit, usedKey] of [
    ['maxTokens', 'tokens'],
    ['maxModelCalls', 'calls'],
    ['maxCostUsd', 'costUsd'],
  ]) {
    if (limit[unit] !== undefined) out[unit] = Math.max(0, limit[unit] - used[usedKey]);
  }
  return out;
};
const tighter = (a = {}, b = {}) => {
  const out = { ...a };
  for (const [unit, value] of Object.entries(b)) {
    out[unit] = out[unit] === undefined ? value : Math.min(out[unit], value);
  }
  return out;
};
const exhausted = (limits) => Object.entries(limits).find(([, value]) => value <= 0);

/**
 * Narrows the workflow's own budget to what the project window still allows. A scope that is already
 * used up refuses the run before any model call, unless the operator passes a recorded override reason.
 */
export async function constrainByProjectBudget({ root, spec, nowMs = Date.now(), override }) {
  const project = await loadProjectBudget(root);
  if (!project) return { spec, notes: [] };
  const { total, byKey } = usageInWindow(await readUsage(root), project.windowMs, nowMs);
  const notes = [];
  if (override) {
    notes.push(`project budget IGNORED by operator override: ${override}`);
    return { spec, notes };
  }
  const providers = { ...(spec.budget.providers ?? {}) };
  let run = spec.budget.run;
  const totalRemaining = toRunLimits(project.total, total);
  if (exhausted(totalRemaining)) {
    throw new Error(
      `project budget exhausted (total, last ${project.windowMs / HOUR_MS}h); pass --ignore-project-budget "<reason>" to override`,
    );
  }
  run = tighter(run, totalRemaining);
  for (const providerId of Object.keys(spec.providers)) {
    const key = usageKey(spec, providerId);
    const limit = project.providers[key];
    if (!limit) continue;
    const remaining = toRunLimits(limit, byKey[key] ?? zero());
    if (exhausted(remaining)) {
      throw new Error(
        `project budget exhausted for ${key} (last ${project.windowMs / HOUR_MS}h); pass --ignore-project-budget "<reason>" to override`,
      );
    }
    providers[providerId] = tighter(providers[providerId], remaining);
    notes.push(
      `project budget ${key}: ${Object.entries(remaining)
        .map(([unit, value]) => `${unit}≤${Math.round(value * 100) / 100}`)
        .join(' ')} left`,
    );
  }
  return { spec: { ...spec, budget: { ...spec.budget, run, providers } }, notes };
}

/** Appends the run's cumulative consumption (idempotent per run: the latest record wins). */
export async function recordUsage({ root, spec, result, now = new Date(), override }) {
  const budget = result.state.budget;
  if (!budget) return;
  const byProvider = {};
  for (const [providerId, bucket] of Object.entries(budget.byProvider ?? {})) {
    const key = usageKey(spec, providerId);
    byProvider[key] = add(byProvider[key] ?? zero(), bucket);
  }
  const record = {
    runId: result.runId,
    at: now.toISOString(),
    total: { tokens: budget.tokens, calls: budget.calls, costUsd: budget.costUsd },
    byProvider,
    ...(override ? { override } : {}),
  };
  await mkdir(path.dirname(usageFile(root)), { recursive: true });
  await appendFile(usageFile(root), `${JSON.stringify(record)}\n`, 'utf8');
}

export async function executeFhUsage({ root, nowMs = Date.now() }) {
  const project = await loadProjectBudget(root);
  const windowMs = project?.windowMs ?? 24 * HOUR_MS;
  const used = usageInWindow(await readUsage(root), windowMs, nowMs);
  return { windowHours: windowMs / HOUR_MS, project, ...used };
}

export function formatUsage({ windowHours, project, total, byKey }) {
  const fmt = (bucket, limit = {}) =>
    `tokens=${bucket.tokens}${limit.maxTokens ? `/${limit.maxTokens}` : ''} calls=${bucket.calls}${limit.maxModelCalls ? `/${limit.maxModelCalls}` : ''} cost=$${Math.round(bucket.costUsd * 1e4) / 1e4}${limit.maxCostUsd ? `/$${limit.maxCostUsd}` : ''}`;
  const lines = [
    `usage in the last ${windowHours}h${project ? '' : ' (no project budget configured)'}`,
  ];
  lines.push(`  total      ${fmt(total, project?.total)}`);
  for (const key of new Set([...Object.keys(byKey), ...Object.keys(project?.providers ?? {})])) {
    lines.push(`  ${key.padEnd(10)} ${fmt(byKey[key] ?? zero(), project?.providers[key])}`);
  }
  return lines.join('\n');
}
