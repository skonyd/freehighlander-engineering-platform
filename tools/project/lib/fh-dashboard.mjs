import { executeRepoAccessShow } from './fh-repo-access.mjs';

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Read-only view of the repo-access policy and its verified audit log (changes go through the CLI). */
export async function buildRepoAccessView(root) {
  const { policy, log } = await executeRepoAccessShow({ root });
  return {
    defaultMode: policy.defaultMode,
    providers: policy.providers,
    limits: policy.limits,
    deny: policy.deny,
    changes: log.map((r) => ({
      seq: r.seq,
      at: r.at,
      provider: r.provider,
      from: r.from,
      to: r.to,
      approverId: r.approverId,
      reason: r.reason,
      status: r.status,
    })),
    changeCommand:
      'fh repo-access set <provider> <none|snapshot|worktree-read|worktree-write> --by <approver> --reason "<why>"',
  };
}

export function renderRepoAccessHtml(view) {
  const rows = Object.entries(view.providers)
    .map(([key, mode]) => `<tr><td>${escapeHtml(key)}</td><td>${escapeHtml(mode)}</td></tr>`)
    .join('');
  const changes = view.changes
    .map(
      (c) =>
        `<tr><td>${c.seq}</td><td>${escapeHtml(c.at)}</td><td>${escapeHtml(c.provider)}</td><td>${escapeHtml(c.from)} → ${escapeHtml(c.to)}</td><td>${escapeHtml(c.approverId)}</td><td>${escapeHtml(c.status)}</td><td>${escapeHtml(c.reason)}</td></tr>`,
    )
    .join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Repository access</title>
<style>body{font:14px system-ui;margin:2rem;max-width:960px}table{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem}td,th{border:1px solid #8884;padding:.35rem .6rem;text-align:left}code{background:#8882;padding:.1rem .3rem}</style></head><body>
<h1>Repository access</h1>
<p>What repository content each provider's models may receive. This page is read-only: a change is a signed human decision made with the CLI.</p>
<p>Default: <strong>${escapeHtml(view.defaultMode)}</strong></p>
<table><thead><tr><th>Provider</th><th>Mode</th></tr></thead><tbody>${rows || '<tr><td colspan="2">no per-provider entries</td></tr>'}</tbody></table>
<h2>Signed changes</h2>
<table><thead><tr><th>#</th><th>When</th><th>Provider</th><th>Change</th><th>By</th><th>Verification</th><th>Reason</th></tr></thead><tbody>${changes || '<tr><td colspan="7">no recorded changes</td></tr>'}</tbody></table>
<p>To change: <code>${escapeHtml(view.changeCommand)}</code></p></body></html>`;
}

/** DashboardModule serving /repo-access and /api/repo-access (GET only, like the whole dashboard). */
export function createRepoAccessModule({ root, web }) {
  return {
    id: 'repo-access',
    async handle({ response, url, method }) {
      if (url.pathname !== '/repo-access' && url.pathname !== '/api/repo-access') return false;
      const view = await buildRepoAccessView(root);
      if (url.pathname === '/api/repo-access') {
        web.writeJson(response, 200, view);
      } else {
        web.writeHtml(response, method === 'HEAD' ? '' : renderRepoAccessHtml(view));
      }
      return true;
    },
  };
}
