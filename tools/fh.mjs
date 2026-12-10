#!/usr/bin/env node

import { parseFhResumeArgs, runFhResume } from './project/lib/fh-resume-command.mjs';

if (process.argv[2] === 'memory') {
  try {
    const {
      executeMemoryAdd,
      executeMemoryList,
      executeMemoryRemove,
      formatMemoryList,
      parseMemoryArgs,
    } = await import('./project/lib/fh-memory.mjs');
    const { findRepoRoot } = await import('./project/lib/state.mjs');
    const parsed = parseMemoryArgs(process.argv.slice(3));
    const root = await findRepoRoot();
    if (parsed.command === 'add') {
      const entry = await executeMemoryAdd({ parsed, root });
      console.log(
        `added ${entry.id} [${entry.tag}] signed by ${entry.approverId}; commit .freehighlander/memory/entries.json`,
      );
    } else if (parsed.command === 'remove') {
      await executeMemoryRemove({ parsed, root });
      console.log(
        `removed ${parsed.id} (signed removal recorded); commit .freehighlander/memory/entries.json`,
      );
    } else {
      console.log(formatMemoryList(await executeMemoryList({ parsed, root })));
    }
    process.exit(0);
  } catch (error) {
    console.error(
      `FreeHighlander fh memory FAIL: ${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  }
}

if (process.argv[2] === 'dashboard') {
  try {
    const web = await import('../apps/web/dist/index.js');
    const { createRepoAccessModule } = await import('./project/lib/fh-dashboard.mjs');
    const { findRepoRoot } = await import('./project/lib/state.mjs');
    const root = await findRepoRoot();
    const started = await web.startDashboardServer({
      modules: [createRepoAccessModule({ root, web })],
    });
    console.log(
      `FreeHighlander dashboard (read-only): ${started.url}  (repo access: ${started.url}/repo-access)`,
    );
  } catch (error) {
    console.error(
      `FreeHighlander fh dashboard FAIL: ${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  }
  await new Promise(() => {}); // keep serving; the open server holds the event loop
}

if (process.argv[2] === 'repo-access') {
  try {
    const access = await import('./project/lib/fh-repo-access.mjs');
    const { findRepoRoot } = await import('./project/lib/state.mjs');
    const parsed = access.parseRepoAccessArgs(process.argv.slice(3));
    const root = await findRepoRoot();
    console.log(
      parsed.command === 'set'
        ? access.formatRepoAccessSet(await access.executeRepoAccessSet({ parsed, root }))
        : parsed.command === 'log'
          ? access.formatRepoAccessLog(await access.verifyRepoAccessLog(root))
          : access.formatRepoAccessShow(await access.executeRepoAccessShow({ root })),
    );
    process.exit(0);
  } catch (error) {
    console.error(
      `FreeHighlander fh repo-access FAIL: ${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  }
}

if (process.argv[2] === 'approver') {
  try {
    const {
      executeApproverInit,
      executeApproverList,
      executeApproverForget,
      executeApproverLock,
      executeApproverRemember,
      formatApproverForget,
      formatApproverRemember,
      executeApproverRevoke,
      executeApproverUnlock,
      formatApproverLock,
      formatApproverRevoke,
      formatApproverUnlock,
      formatApproverInit,
      formatApproverList,
      parseApproverArgs,
    } = await import('./project/lib/fh-approver.mjs');
    const { findRepoRoot } = await import('./project/lib/state.mjs');
    const parsed = parseApproverArgs(process.argv.slice(3));
    const root = await findRepoRoot();
    console.log(
      parsed.command === 'init'
        ? formatApproverInit(await executeApproverInit({ parsed, root }))
        : parsed.command === 'revoke'
          ? formatApproverRevoke(await executeApproverRevoke({ parsed, root }))
          : parsed.command === 'unlock'
            ? formatApproverUnlock(await executeApproverUnlock({ parsed }))
            : parsed.command === 'lock'
              ? formatApproverLock(await executeApproverLock({ parsed }))
              : parsed.command === 'remember'
                ? formatApproverRemember(await executeApproverRemember({ parsed }))
                : parsed.command === 'forget'
                  ? formatApproverForget(await executeApproverForget({ parsed }))
                  : formatApproverList(await executeApproverList({ root })),
    );
    process.exit(0);
  } catch (error) {
    console.error(
      `FreeHighlander fh approver FAIL: ${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  }
}

if (process.argv[2] === 'run') {
  try {
    const {
      executeFhCircuits,
      executeFhDecide,
      executeFhResume,
      executeFhRun,
      formatCircuits,
      formatDecideSummary,
      formatRunSummary,
      parseFhRunArgs,
      runExitCode,
    } = await import('./project/lib/fh-run.mjs');
    const { findRepoRoot } = await import('./project/lib/state.mjs');
    const parsed = parseFhRunArgs(process.argv.slice(3));
    const root = await findRepoRoot();
    // First Ctrl-C: stop starting new nodes, let in-flight ones finish, keep the run resumable.
    const controller = new AbortController();
    process.on('SIGINT', () => {
      if (controller.signal.aborted) process.exit(130);
      console.error('stopping after in-flight nodes (Ctrl-C again to force quit)...');
      controller.abort();
    });
    if (parsed.command === 'check') {
      const { executeFhCheck, formatCheck } = await import('./project/lib/fh-check.mjs');
      const report = await executeFhCheck({ parsed, root, health: !parsed.offline });
      console.log(parsed.json ? JSON.stringify(report, null, 2) : formatCheck(report));
      process.exit(report.ok ? 0 : 1);
    }
    if (parsed.command === 'verify' || parsed.command === 'lineage') {
      const audit = await import('./project/lib/fh-audit.mjs');
      if (parsed.command === 'verify') {
        const report = await audit.executeFhVerify({ parsed, root });
        console.log(audit.formatVerify(report));
        process.exit(report.ok ? 0 : 1);
      }
      const thread = await audit.executeFhLineage({ parsed, root });
      console.log(parsed.json ? JSON.stringify(thread, null, 2) : audit.formatLineage(thread));
      process.exit(0);
    }
    if (parsed.command === 'init') {
      const t = await import('./project/lib/fh-templates.mjs');
      console.log(t.formatInit(await t.executeFhInit({ parsed, cwd: process.cwd() })));
      process.exit(0);
    }
    if (parsed.command === 'report') {
      const { executeFhReport, formatReport } = await import('./project/lib/fh-report.mjs');
      const report = await executeFhReport({ parsed, root });
      console.log(parsed.json ? JSON.stringify(report, null, 2) : formatReport(report));
      process.exit(0);
    }
    if (parsed.command === 'cleanup') {
      const { executeFhCleanup, formatCleanup } = await import('./project/lib/fh-check.mjs');
      console.log(formatCleanup(await executeFhCleanup({ parsed, root })));
      process.exit(0);
    }
    if (parsed.command === 'export-patch') {
      const { executeFhExportPatch, formatExportPatch } =
        await import('./project/lib/fh-check.mjs');
      console.log(formatExportPatch(await executeFhExportPatch({ parsed, root })));
      process.exit(0);
    }
    if (parsed.command === 'usage') {
      const budget = await import('./project/lib/fh-project-budget.mjs');
      console.log(budget.formatUsage(await budget.executeFhUsage({ root })));
      process.exit(0);
    }
    if (parsed.command === 'circuits') {
      console.log(formatCircuits(await executeFhCircuits({ parsed, root })));
      process.exit(0);
    }
    if (parsed.command === 'reassign') {
      const { executeFhReassign, formatReassign } = await import('./project/lib/fh-run.mjs');
      console.log(formatReassign(await executeFhReassign({ parsed, root })));
      process.exit(0);
    }
    if (parsed.command === 'decide') {
      const decided = await executeFhDecide({ parsed, root });
      console.log(formatDecideSummary(decided, parsed));
      process.exit(decided.recorded ? 0 : 2);
    }
    const outcome =
      parsed.command === 'resume'
        ? await executeFhResume({ parsed, root, signal: controller.signal })
        : await executeFhRun({ parsed, root, signal: controller.signal });
    console.log(parsed.json ? JSON.stringify(outcome.result, null, 2) : formatRunSummary(outcome));
    process.exit(runExitCode(outcome.result.status));
  } catch (error) {
    console.error(`FreeHighlander fh run FAIL: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}

try {
  const parsed = parseFhResumeArgs(process.argv.slice(2));
  const result = runFhResume({ parsed });

  if (result.bootstrap !== null) {
    console.log(
      `bootstrap=${result.bootstrap.status} repository=${result.bootstrap.repository} root=${result.repositoryRoot}`,
    );
  }
  if (result.doctor.stdout.trim()) process.stdout.write(result.doctor.stdout);
  if (result.doctor.stderr.trim()) process.stderr.write(result.doctor.stderr);
  if (result.resume.stdout.trim()) process.stdout.write(result.resume.stdout);
  if (result.resume.stderr.trim()) process.stderr.write(result.resume.stderr);

  console.log(`fh_resume=${result.status}`);

  if (result.status === 'FAILED') {
    process.exitCode = 1;
  } else if (result.status === 'INSPECTED_WITH_BLOCKERS') {
    process.exitCode = 2;
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`FreeHighlander fh FAIL: ${message}`);
  process.exitCode = 1;
}
