# Benchmark: single model vs FreeHighlander pipeline (roadmap C1)

**Status:** first run, 2026-12-10. Small sample: treat as a first signal, not evidence.

8 fixed micro tasks (`tasks/`: bug fixes, two implementations, one refactor), 3 modes, hidden tests the models never see
decide correctness. Raw rows: `results/run-2026-12-10.json`.

```powershell
$env:FH_BENCH_CLAUDE = "<path to claude.exe>"; $env:FH_BENCH_CODEX = "<path to codex.exe>"
node docs/evaluation/benchmark/run.mjs [--tasks a,b] [--modes claude,codex,fh] [--out file.json]
```

It spends real subscription quota (about 3.5M tokens for the full set). Both executables' directories must be on PATH
for the `fh` mode.

## Result (8 tasks per mode)

| mode | correct | avg tokens | avg time |
|---|---|---|---|
| Claude Code alone | 7/8 | 155k | 10 s |
| Codex alone | 8/8 | 110k | 36 s |
| FreeHighlander pipeline (Claude plan, Codex code, tests, Claude review) | 7/8 | 191k | 100 s |

Both Claude and the pipeline failed `fix-pad-date`; Codex passed it. The pipeline's own review did not catch it
(the run completed). The cause was not investigated yet.

## Reading

- On tasks this small the pipeline is about 10x slower than Claude alone and about 1.7x more tokens than Codex alone,
  with no accuracy gain. Plan and review rounds re-read the repository each time.
- Not measured here, and the reason the pipeline exists: independent review of larger changes, signed human approval,
  bound evidence, audit trail. Tasks with several files, ambiguous specs or risky actions are the next benchmark.
- Limits: 1 run per cell (no variance), tasks are well specified, hidden tests are few, token counts include cache reads
  and are not comparable across vendors one-to-one.

## Next

Investigate `fix-pad-date`; add 3-4 multi-file tasks with a seeded wrong plan to see whether the reviewer catches it;
repeat each cell 3 times.
