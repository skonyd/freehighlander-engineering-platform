# Approval integrity (human decisions)

**Status:** IMPLEMENTED for `fh run` HUMAN / NEEDS_HUMAN decisions (roadmap 1.7).

## Problem

"LLM output is data, never authority" fails if whatever produced the output can also approve it.
Before 1.7 a decision hash was a plain `sha256`; any process able to run `fh run decide` or write
`state.json` could mint a valid-looking approval, including an agent with shell access.

## Mechanism

1. **Approver identities** — `fh approver init --id <name>` creates an Ed25519 key pair. The private key is
   encrypted with a passphrase typed by the human (scrypt N=2^15 + AES-256-GCM, id and public key
   authenticated) and stored **outside the repository** (`~/.freehighlander/approvers/<id>.json`, 0600).
2. **Signed decisions** — `fh run decide --approve|--deny --by <id>` prompts for the passphrase on an
   interactive terminal (never from arguments or environment), unlocks the key in memory and signs
   `request hash + decision + approver + time`. The request hash already binds workflow, bindings, risk tier
   and the exact reviewed output, so a signature cannot be replayed on other evidence.
3. **Trust store** — `.freehighlander/approvers.json` holds public keys only. It is a **chain**: the first
   entry is a self-signed root, every later entry must be signed by an already-trusted approver
   (`fh approver init --id <new> --sponsor <existing>` asks for the sponsor's passphrase). Hand-edited or
   unsigned entries are ignored.
4. **Verification** — `fh run resume` re-verifies every recorded decision (request binding **and** signature
   against the trust store). Unsigned, forged, stale or untrusted decisions are rejected and the node keeps
   waiting. With no trusted approver configured, no decision is accepted (fail-closed).

## Signed overrides and revocation

- **Egress override:** `--allow-remote-egress` now needs `--by <approver>` and the approver's passphrase on an
  interactive terminal. The signed grant is bound to the workflow hash and data classification, valid for 15
  minutes, verified against the trust store and recorded in telemetry (`run.started.egressGrant`, or a
  `policy.decision` event on resume). The runner itself refuses `policyApproved` without that evidence.
- **Revocation:** `fh approver revoke --id <x> --by <y>` appends a signed revocation. A revoked approver's
  decisions and grants stop verifying (including past ones); the root cannot be revoked; an approver may
  retire their own key; an approver revoked earlier cannot revoke others. Commit the file so the change is
  reviewed and pinned.

## What this stops

- an agent or script minting an approval by computing the decision hash or editing `state.json`;
- an agent adding itself to the trust store by editing the JSON;
- replaying an approval on different evidence, flipping approve ↔ deny, or approving as someone else;
- non-interactive approval (no passphrase prompt without a terminal).

## What it does not stop (be honest about the boundary)

- Anyone who **knows the passphrase** and has the key file can approve. Keep both private; use a strong
  passphrase; back up the key file separately from the repository.
- The **root pin** depends on the trust store being committed. Once `.freehighlander/approvers.json` is in git,
  the working copy's root must equal the root at `HEAD`; deleting the file and bootstrapping a new self-signed
  root is refused (nothing is trusted until the reviewed file is restored). Before the first commit there is
  nothing to pin (`fh run check` warns). An attacker who can also **commit** the replacement locally bypasses
  the pin; the remaining defense is review: `/.freehighlander/` is under CODEOWNERS, so enable branch
  protection / required review on the remote.
- Same-user malware that can read terminal input (keylogger, pty driving with a known passphrase) defeats any
  local passphrase scheme. Hardware-backed keys / a separate approval device are the next step.
- Operator overrides other than egress do not exist yet (e.g. there is no budget override).

## Not yet done

- Remote-anchored pinning (e.g. a signed tag or a hash held outside the working copy).

- A budget override (human-approved continuation after exhaustion).
- Hardware key (WebAuthn/PIV) support; enterprise identity stays under ADR-0023.

## Session unlock (type the passphrase once)

`fh approver unlock --id <name> [--ttl 2h]` asks for the passphrase once, then hands the decrypted key to a
detached holder process (memory only, `~/.freehighlander/agent/<id>.sock`, dir `0700`, socket `0600`). Until the
TTL (default 2h, max 8h) or `fh approver lock --id <name>`, `decide`, `memory add/remove`, `approver
revoke` and `--allow-remote-egress` sign without prompting. `FH_NO_AGENT=1` forces the prompt.

Trade-off, stated plainly: while unlocked, **any process running as your OS user can obtain the key**
(same trust model as an ssh-agent), including an AI agent working in your session. The passphrase is no
longer proof of human presence during the window. Keep the TTL short, lock when done, and treat the
decision itself (`--approve`/`--deny`) as a human act: nothing here changes that the request hash binds
exactly what was approved, and `fh run verify` still audits it. For the strictest posture, skip unlock.

## No passphrase at all (`remember`)

`fh approver remember --id <name>` verifies the passphrase once and stores it (mode `0600`) beside the
key in `~/.freehighlander/approvers/<name>.pass`; from then on no command ever prompts. The key file and
trust chain are unchanged, so earlier signatures stay valid. **This removes the passphrase as a barrier:**
anything that can read your home directory can sign, so the signature proves "this machine's user
account", not "a human just decided". `fh approver forget --id <name>` removes it; `FH_NO_AGENT=1` ignores
it per command. Choose this only for a single-user development machine.
