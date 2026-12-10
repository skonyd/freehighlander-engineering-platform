import { copyFile, mkdir, readdir, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const examplesDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../examples/workflows',
);

/** Curated starting points: name -> [example file, one-line purpose]. */
export const TEMPLATES = {
  'plan-review': ['plan-review.yaml', 'planner + deterministic gate + reviewer (offline demo)'],
  'human-gate': ['plan-human-gate.yaml', 'plan, signed human approval, hand-off'],
  'code-change': [
    'code-change-pipeline.yaml',
    'plan, code, isolated apply, tests, verdict review, human approval',
  ],
  'self-cli': [
    'pilot-self-cli.yaml',
    'real CLI models (claude + codex) working on a repo worktree',
  ],
  debate: ['design-debate.yaml', 'multi-model debate with a verdict'],
  'refine-loop': ['refine-loop.yaml', 'draft and review loop until the reviewer passes'],
};

export function parseInitArgs(argv) {
  const parsed = { command: 'init', template: undefined, out: undefined, list: false };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') parsed.list = true;
    else if (arg === '--out') {
      parsed.out = argv[(i += 1)];
      if (!parsed.out) throw new Error('--out needs a path');
    } else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (parsed.template === undefined) parsed.template = arg;
    else throw new Error('only one template name is accepted');
  }
  if (!parsed.list && !parsed.template) {
    throw new Error('template name is required (see: fh run init --list)');
  }
  return parsed;
}

export function listTemplates() {
  return Object.entries(TEMPLATES).map(([name, [file, purpose]]) => ({ name, file, purpose }));
}

export async function executeFhInit({ parsed, cwd }) {
  if (parsed.list) return { templates: listTemplates() };
  const entry = TEMPLATES[parsed.template];
  if (!entry) {
    throw new Error(
      `unknown template "${parsed.template}" (available: ${Object.keys(TEMPLATES).join(', ')})`,
    );
  }
  const target = path.resolve(cwd, parsed.out ?? `${parsed.template}.yaml`);
  const exists = await access(target).then(
    () => true,
    () => false,
  );
  if (exists) throw new Error(`${target} already exists; choose another --out`);
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(path.join(examplesDir, entry[0]), target);
  return { created: target, template: parsed.template, next: `fh run check ${target}` };
}

export function formatInit(result) {
  if (result.templates) {
    return result.templates.map((t) => `${t.name.padEnd(14)} ${t.purpose}`).join('\n');
  }
  return `created ${result.created}\nnext: ${result.next}, then fh run ${result.created} --task "<what to do>"`;
}

export async function templateFilesExist() {
  const present = new Set(await readdir(examplesDir));
  return Object.values(TEMPLATES).every(([file]) => present.has(file));
}
