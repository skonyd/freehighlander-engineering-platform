# Workspace side effects (COMMAND nodes)

**Status:** IMPLEMENTED for `fh run` COMMAND nodes (roadmap 1.5): isolated edits, registered commands, diff evidence and a
capability-gated local commit. Not implemented: push (never), OS-level sandboxing.

## Flow

```text
MODEL (output: changes)  --validated data-->  COMMAND apply-changes  --> isolated git worktree
                                              COMMAND run <id>       --> operator-registered command, no shell
                                              COMMAND diff           --> bounded diff + change-budget verdict
```

## Controls

| Control | What it does |
| --- | --- |
| Isolation | Work happens in a **detached git worktree** under `.freehighlander/runtime/workspaces/`, created at the exact HEAD of `--repo`. The target checkout is never modified; uncommitted changes there are not included. |
| Data, not code | A model can only return a *change set* (`output: changes`: relative paths + file contents). It is parsed strictly, paths are validated (no `..`, absolute paths, backslashes, control characters, `.git`), duplicates rejected, size bounded. |
| Operator-owned commands | `run` nodes reference ids from `.freehighlander/commands.yaml` (CODEOWNERS-reviewed). Executables are bare names with fixed args, run **without a shell**, with an **allowlisted environment** and a timeout. A workflow or model cannot add or alter a command. |
| Sandbox policy | Every write and command is authorized with `evaluateSandboxPermission` (`.freehighlander/sandbox-policy.yaml`): target must stay inside the worktree, command needs cwd inside, a timeout and an env allowlist. |
| Change budget | `diff` evaluates the result against `change_budget` (allowed/forbidden path prefixes such as `.git/`, `.github/`, `.freehighlander/`, `node_modules/`; file/line limits; binary/generated). A violation, or an empty diff, **fails** the node. |
| Links | Parent directories are created one segment at a time; a symlink or file anywhere on the path is refused, so links committed in the target repo cannot redirect writes outside the worktree. |
| Evidence | Failed commands keep a redacted, bounded output tail; the diff, its hash and the manifest are stored as artifacts and feed the reviewer and the human approval request. |
| Ordering | COMMAND nodes are rejected inside a PARALLEL scope (workspace effects are sequential). The budget's wall clock also bounds command timeouts. |
| Gated commit | The optional `commit` action writes a **local branch** (`<prefix>/<run>`) in the target repository's object store. It needs (1) a HUMAN approval node and a `diff` node earlier in the workflow (checked at load time), (2) the operator's **`GIT_WRITE` capability ACTIVE** in the durable authority state (default DENY; enabled through the authority UI with exact human approval and SYSTEM_POLICY), (3) the worktree HEAD unchanged since creation, (4) `git_author` in the operator registry. Hooks are disabled, only the diffed paths are staged, and the commit message comes from the workflow, never from model output. Nothing is ever pushed or merged. |

## Honest limits

- **Commands run with your user's privileges.** `npm test` executes whatever the repository's scripts say, in
  the worktree, with network access. The sandbox policy decides *whether* a command is allowed; it does not
  contain it at the OS level. For untrusted repositories or models, run `fh` inside a container or VM.
- The command executor reports success/failure, not the exact exit code (any failure is reported as `1`).
- The registry and `change_budget` are only as trustworthy as their review: keep `.freehighlander/` under
  CODEOWNERS and branch protection.
- Worktrees are kept for inspection; remove them with `git worktree remove --force <path>`.

## Next

OS-level isolation (container/namespace), exact exit codes, binding the capability approval to the run's exact
revision/scope (today the gate checks activity + unchanged HEAD), push/PR creation as separate gated capabilities.
