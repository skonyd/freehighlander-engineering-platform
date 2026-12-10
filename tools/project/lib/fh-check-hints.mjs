/**
 * One-line "what to do next" for the messages `fh run check` produces. Matching is on the message text
 * (the messages are ours), and a message without a rule simply has no hint. Hints only ever name
 * commands and files of this tool; they never contain data from the checked workflow beyond its ids.
 */
const RULES = [
  [
    /^provider (\S+): cli "(.+)" is not in \.freehighlander\/cli-providers\.yaml/,
    (m) =>
      `add a "${m[2]}" entry under providers in .freehighlander/cli-providers.yaml (copy the codex or claude-code entry), or point the provider at a registered cli`,
  ],
  [
    /^provider (\S+): set (\S+) \(or FH_PROVIDER_API_KEY\)/,
    (m) =>
      `export the key in this shell before running (PowerShell: $env:${m[2]}='...'; bash: export ${m[2]}=...); it is read from the environment only`,
  ],
  [
    /^provider (\S+): egress denied/,
    () =>
      'use a LOCAL provider, lower the workflow classification, or re-run with --allow-remote-egress --by <approver id> (signed human override)',
  ],
  [
    /health check (failed|errored)/,
    () =>
      'run the provider by hand (for a CLI: `<executable> --version`; make sure it is on PATH and logged in), then `fh run circuits` to see its state',
  ],
  [
    /^node (\S+): command "(.+)" is not in the command registry/,
    (m) =>
      `register "${m[2]}" in .freehighlander/commands.yaml, or pass --commands <file> with your registry`,
  ],
  [
    /^--repo .* is not a git repository with a commit/,
    () => 'pass --repo <path> pointing at a git repository that has at least one commit',
  ],
  [
    /uncommitted changes; the worktree starts from HEAD/,
    () => 'commit or stash your changes first; the isolated worktree is created from HEAD',
  ],
  [
    /^human node (\S+) does not directly include/,
    () => 'add the edge named in the message so the approver sees the evidence itself',
  ],
  [
    /no trusted approver exists/,
    () => 'create one: fh approver init --id <name> (then commit .freehighlander/approvers.json)',
  ],
  [
    /approver trust store is not committed to git/,
    () => 'git add .freehighlander/approvers.json && git commit (the trust root is pinned to HEAD)',
  ],
  [
    /^approver trust store: /,
    () => 'run `fh approver list` and fix or re-create the entry it reports',
  ],
  [
    /^node (\S+): no verified memory entries for tag "(.+)"/,
    (m) => `add one: fh memory add --tag ${m[2]} --by <approver id> --text "<fact>"`,
  ],
  [
    /memory entr(y is|ies are) untrusted or invalid/,
    () => 'run `fh memory list` to see which, then remove or re-sign them with a trusted approver',
  ],
  [
    /^node (\S+): provider "(.+)" may not receive (\S+) repository access/,
    (m) =>
      `grant it: fh repo-access set ${m[2]} ${m[3]} --by <approver id> --reason "<why this provider may read the repo>"`,
  ],
  [
    /has no (worktree_read_args|worktree_write_args) profile/,
    (m) =>
      `add ${m[1]} to that cli entry in .freehighlander/cli-providers.yaml (a tool profile limited to file read${m[1] === 'worktree_write_args' ? '/edit' : ''} tools, no shell, no network)`,
  ],
  [
    /worktree-write needs the role to declare output/,
    () => 'give the role `output: { type: changes }` so the collected edits have a contract',
  ],
  [
    /circuit is OPEN/,
    () =>
      'wait for the cool-down, or reset it: fh run circuits --reset <provider id> (it opens again if the provider is still failing)',
  ],
  [
    /circuit state file is unreadable/,
    () =>
      'run `fh run circuits`; if it stays unreadable, delete .freehighlander/runtime/circuits.json',
  ],
  [
    /no run budget configured/,
    () => 'add `budget: { run: { maxModelCalls: 12, maxTokens: 300000 } }` to the workflow',
  ],
  [
    /roles with a direct `model` use the CLI default provider/,
    () => 'declare `providers` and `bindings` in the workflow so each role names its provider',
  ],
];

export function hintFor(message) {
  for (const [pattern, build] of RULES) {
    const match = pattern.exec(message);
    if (match) return build(match);
  }
  return undefined;
}

export function hintsFor(messages) {
  return messages.flatMap((message) => {
    const hint = hintFor(message);
    return hint ? [{ message, hint }] : [];
  });
}
