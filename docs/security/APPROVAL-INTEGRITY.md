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
- Operator flags such as `--allow-remote-egress` are not signed; they are set by whoever invokes the command.

## Not yet done

- Remote-anchored pinning (e.g. a signed tag or a hash held outside the working copy).

- Signed operator overrides (egress approval, budget override) and approver revocation.
- Hardware key (WebAuthn/PIV) support; enterprise identity stays under ADR-0023.
