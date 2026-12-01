# Local footprint and project lifecycle (#577)

Date: 2026-11-28. Status: all four stories implemented as a stack of
pull requests (#597 to #614); results are in the last section. Each
finding links to the issue that carries its design and acceptance
criteria, so this document stays an index and a baseline.

## Why this exists

loctx runs on the user's laptop. Disk, CPU and memory are shared with
the editor, the browser and the build, so what loctx costs while nobody
is querying it is part of the product. This review measured one real
install and read the paths that run when the daemon is idle.

## Baseline (2026-11-28)

Reference workspace: 10 active projects, 12,688 files, 32,031 chunks,
`Xenova/all-MiniLM-L6-v2` (384 dimensions). Data dir: 1.5 GB.

| Item | Size | Note |
|---|---|---|
| `file_enrichments` | 373 MB | `duplicates` payloads are 345 MB; largest single payload 17 MB |
| `chunks_fts` content + index | 290 MB | 204 MB of chunk text in 32,577 rows |
| LanceDB table | 257 MB | about 49 MB is vectors; the rest is the same chunk text |
| `state.sqlite3-wal` | 252 MB | high-water mark, never truncated |
| `tools/` | 343 MB | semgrep + lizard venv (294 MB), ast-grep binary (48 MB) |
| Other SQLite tables and indexes | about 45 MB | `symbol_refs`, `chunks`, `files`, logs |

Other measurements:

- 1,349 `file_enrichments` rows point at files that no longer exist.
- `usage_stats` records queries for 2 of the 10 active projects. The
  largest project holds 69% of indexed files and has none.
- The daemon was not running during the review. RSS and CPU baselines
  are still to be captured (story 3, #580).

## Findings

### Storage

| # | Finding | Where | Issue |
|---|---|---|---|
| S1 | WAL has no size limit; no truncating checkpoint; no `VACUUM` | `storage/state.ts` constructor | #582 |
| S2 | File and project deletes leave `file_enrichments` rows behind | `StateStore.deleteFile`, `deleteProject`, `purgeProjectContents` | #583 |
| S3 | Duplicate detection stores every stride-1 token window as JSON | `analyzers/duplicates.ts`, `find_duplicate_groups_*` | #586 |
| S4 | Chunk text is stored in both Lance and FTS5 | `storage/vectors.ts` schema, `chunks_fts` | #587 |
| S5 | FTS deletes filter on an `UNINDEXED` column, a full scan per re-indexed file | `delete_chunks_fts_for_file` | #587 |
| S6 | Deactivated projects keep all their data until purged by hand | `/api/projects/deactivate` | #581 |

### CPU

| # | Finding | Where | Issue |
|---|---|---|---|
| C1 | Periodic reconcile reads and SHA-256s every file every 10 minutes | `ProjectIndexer.indexFile` | #585 |
| C2 | The watcher rebuilds the ignore filter on every file event | `WatcherService.dispatch` | #584 |
| C3 | External analyzers launch one process per file | `container.ts` `ANALYZERS` | #591 |
| C4 | No thread cap; background work ignores battery state | `embeddings/local.ts`, `start.ts` | #590 |

Indexing concurrency stays with #447 and #488 to #491.

### Memory

| # | Finding | Where | Issue |
|---|---|---|---|
| M1 | The embedding model loads at boot and is never released | `buildRuntime`, `LocalEmbeddingProvider` | #588 |
| M2 | Every stdio MCP session builds a full runtime with its own model | `apps/mcp/src/server.ts` | #589 |

## Plan

Four stories under #577, in dependency order.

1. **#578 Bounded state footprint and cheap idle passes.** #582, #583,
   #584, #585. No schema or retrieval change.
2. **#579 Shrink the index on disk.** #586, #587. Schema migrations;
   #587 needs an eval run.
3. **#580 Lower resource use while running.** #588, #589, #590, #591.
4. **#581 Project lifecycle auto mode.** #592 to #596.

Stories 1 and 2 come first because they shrink every project. On the
baseline, archiving the largest project would free about 300 MB today
and about 100 MB once story 2 lands, so the value of archiving should
be judged after the bloat is gone.

## Lifecycle model (#581)

`projects.active` remains the user's opt-in. A new `lifecycle` column
records what the system has done with an opted-in project.

| State | Watcher | Periodic work | Searchable | Disk |
|---|---|---|---|---|
| `active` | on | yes | yes | full |
| `sleeping` | off | no | yes, flagged as possibly stale | full |
| `archived` | off | no | no; listed in the resolved scope | compressed archive |

- `active → sleeping` after `sleep_after_days` idle.
- `sleeping → archived` after `archive_after_days` idle, or sooner under
  a `disk_budget_mb`, least recently used first.
- A scoped query, a `cwd` inside the project, a newer `.git/index`, or a
  user action wakes or restores it. Workspace-wide queries do neither.
- Restore loads the archived rows and vectors, then reconciles. Only
  files edited while archived are re-embedded. An archive written under
  a different embedding identity or schema version is discarded and the
  project re-indexes.
- `lifecycle.mode` is `off`, `suggest` or `auto`. The first release
  defaults to `suggest`, which lists candidates and moves nothing.

Archive format, crash handling and the scheduler are specified in #594
and #595.

## Risks

- **Stat fast path (#585).** A same-size edit that preserves mtime is
  invisible to a stat check. Startup and one pass per
  `reconciliation.verify_interval_hours` still hash contents, and
  watcher events always do.
- **Winnowing (#586).** Clones between 50 and 73 tokens become
  probabilistic at the default setting. `winnow: 1` restores exhaustive
  matching.
- **Single text store (#587).** Vector hits need one extra SQLite lookup
  per query. The eval report is the gate.
- **Idle unload (#588).** `pipeline.dispose()` has hung before (#213);
  the provider stops unloading after the first timeout.
- **Archive (#594).** A crash between the SQLite purge and the vector
  delete leaves orphan vectors, which boot cleans up for every archived
  project.

## Acceptance for the epic

- Reference data dir under 500 MB with no retrieval regression.
- A periodic reconcile over an unchanged workspace reads no file
  contents.
- Idle projects stop costing CPU, then disk, on schedule, and come back
  without re-embedding.

## Results (2026-11-28)

Measured on a scratch copy of the reference install, opened with the
build at the top of the stack. The live data directory was not touched.

| Item | Before | After upgrade + one maintenance pass |
|---|---|---|
| `state.sqlite3` + WAL | 990 MB | 109 MB |
| LanceDB table | 257 MB | 53 MB |
| Schema upgrade, 11 to 15 | | 4.7 s, nothing re-embedded |

The startup backfill then re-derives duplicate windows, an estimated
17 MB, so the data dir excluding `tools/` lands near 180 MB against the
500 MB target.

Where the space was:

- 345 MB of stride-1 duplicate windows stored as JSON (#586).
- 169 MB of the 204 MB of FTS text was 563 duplicate rows; one 542 KB
  chunk was stored 307 times (#587). Unique text is 34.6 MB.
- About 200 MB of the Lance table was the same chunk text (#587).
- 252 MB of WAL that was never truncated (#582).

Other measurements:

| Change | Result |
|---|---|
| Model idle unload (#588) | process RSS 284 MB loaded, 158 MB after unload, 118 MB at boot |
| Analyzer batching (#591), 97 files | semgrep 130 s to 3.5 s; lizard 7.9 s to 0.4 s; ast-grep 1.5 s to 0.1 s |
| Thread cap (#590), 14 cores | default of half the cores matches what ONNX already chose; the gain is the knob |
| Retrieval eval | Hit@10 0.771, MRR@10 0.404, nDCG@10 0.458 before and after every retrieval-touching change |

Still to measure once the stack is merged and a daemon runs on it:
daemon RSS idle and indexing, stdio MCP RSS in bridge mode, and
reconcile wall time on the reference workspace.

## What the work turned up

- **Lizard data was always empty (#598).** The parser could not read
  lizard 1.23+ output, so all 12,934 stored results held no functions.
  Quality findings and Code Health scores change once it is fixed.
- **ast-grep exit code 1 (#591).** Files with an error-level match were
  stored as failed.
- **Reconcile loop gaps (#593).** A project activated after boot was
  never reconciled periodically, and a daemon booted with no active
  project never reconciled at all.
- **Contentless-delete FTS5 does not maintain BM25 statistics (#610).**
  The first design for #587 used `contentless_delete=1`. On SQLite
  3.53.2 such a table never decrements its row count or token totals on
  delete, so ranking drifts with every re-index, and `'optimize'` does
  not repair it. The eval harness measures a fresh index and showed no
  change. The fix is an external-content table over `chunk_text`. Lesson
  for future storage changes: test ranking after churn, not only on a
  fresh index; `state-fts-stats.test.ts` now does.

## Follow-ups

- #601: lizard end lines overrun for TypeScript, so a chunk can inherit
  its neighbour's CCN.
- #602: `maintain()` should sweep chunks whose file row is gone.
- `analyzers.batch_size` has no field on the Analyzers tab.
- FTS `'optimize'` runs on every maintenance pass; it may want a
  threshold on large, busy indexes.

