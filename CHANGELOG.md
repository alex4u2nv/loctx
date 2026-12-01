# Changelog

[Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), [SemVer](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- loctx now records when each project was last used (#592), the first
  step of the project lifecycle (#581). The state DB moves to schema 14,
  which adds `lifecycle` (`awake`, `sleeping` or `archived`, enforced by
  a CHECK), `lifecycle_changed_at`, `lifecycle_pinned`,
  `last_activity_at`, `lifecycle_op` and `archive_bytes` to `projects`.
  Upgraded rows start `awake` with their activity and change times set
  to the upgrade time, so no project looks idle on day one. A scoped
  search, a scoped `find_usages`, `find_literal`, `find_duplicates`,
  `quality_report` or `refresh_workspace` call, `POST /api/find-literal`
  with a `path`, an accepted watcher event and activating a project
  each count as use. Workspace-wide calls, paths outside every project,
  reconciles, analyzer backfills, health scoring and admin page reads
  do not. Each process writes a project's timestamp at most once a
  minute, the timestamp never moves backwards, and a failed write never
  fails the request. `GET /api/projects` and `GET /api/projects/:id`
  rows gain `lifecycle: { state, pinned, lastActivityAt, changedAt }`.
  Nothing sleeps or archives yet; this release only records. A DB at
  schema 14 refuses to open in an older loctx, as with every bump.
- Projects can sleep (#593). A sleeping project stays opted in and
  searchable but costs no background CPU: no watcher, no periodic
  reconcile, no analyzer backfill, no health scoring. A scoped search
  or tool call against it wakes it in the background and is served from
  the existing index meanwhile; the wake attaches a watcher, runs one
  stat-trusting reconcile that indexes edits made while it slept, and
  backfills its analyzers. Workspace-wide searches return hits from
  sleeping projects and never wake them. Every search response (HTTP
  `/api/search` and MCP `search_workspace`) gains `lifecycle`: a notice
  for the scoped project when it is not awake, and one per sleeping
  project that contributed a hit, at most 20. Activating a sleeping
  project wakes it. The daemon owns one `ProjectLifecycle` service
  (`sleep`, `wake`, `noteUse`, `setPinned`); nothing puts a project to
  sleep yet, since the scheduler (#595) and the CLI and UI verbs (#596)
  come later. A daemon upgraded from an earlier build sees every project
  awake and behaves as before.
- Projects can be archived and restored without re-embedding (#594).
  `ProjectLifecycle.archive` writes one file per project,
  `<data dir>/archives/<project id>.loctxarc` (format 1: a Brotli
  compressed SQLite payload with a trailing JSON manifest and SHA-256
  hashes of both sides), then removes the project's rows from every
  per-project table and its vectors from LanceDB. `usage_stats` stays.
  `restore` loads the rows and vectors back without calling the
  embedding model, marks the project awake, deletes the archive and
  runs one stat-trusting reconcile, so only files edited, added or
  deleted while archived cost any work. An archive written under
  another embedding model, by a newer schema, in an unknown format, with
  a bad hash or missing columns, or whose file is gone is discarded:
  the project re-indexes from disk and the result names the reason in
  `fallback`. Both operations work in 500-file transactions with yields
  in between and hold at most one batch of vectors (1024 out, 1000 in)
  in memory, refuse with `insufficient_disk` below twice the expected
  size plus 256 MiB free, and run one at a time per daemon. A crash
  before the commit point leaves the project as it was; a crash after
  it leaves the project archived (or restored), and the next boot
  finishes or rolls back the operation and sweeps stray files. While a
  project is archived or mid-operation, the indexer refuses writes to
  it (`ProjectFrozenError`: `/api/index` with its path answers 409,
  `refresh_workspace` with its path a tool error, workspace-wide index
  calls skip it), the reconciler skips it, and search, `find_usages`
  and `find_literal` return none of its rows. Workspace-wide searches
  list every archived or mid-operation project in `lifecycle`. A scoped
  search or tool call, `wake`, or activating an archived project
  restores it. Purge, rebuild and both index resets delete the affected
  archive files. No schema change. Nothing archives a project on its
  own yet; the scheduler (#595) and the CLI and UI verbs (#596) follow.
- A lifecycle scheduler decides when projects sleep, wake and archive
  (#595). New config section `lifecycle`: `mode` (`off`, `suggest`,
  `auto`; default `suggest`), `sleep_after_days` (7), `archive_after_days`
  (30) and `disk_budget_mb` (0, MiB), each `0` disabling its rule. An
  opted-in project idle for `sleep_after_days` sleeps; one idle for
  `max(archive_after_days, sleep_after_days)` archives instead; a
  deactivated project that still holds index data archives after the
  same time; a sleeping project whose `.git/index` or root directory
  changed since it went to sleep wakes. With a budget, the least
  recently used sleeping, then deactivated, then idle awake projects are
  archived until the projected footprint fits, never one used in the
  last 24 hours. Pinned projects are never slept or archived, and busy
  ones (reconciling, rebuild pending, mid-operation) get no action.
  `suggest` computes and logs the plan and moves nothing, so an upgraded
  install changes nothing on its own. `auto` runs the plan hourly (first
  tick two minutes after boot): wakes, then sleeps, then at most two
  archives, re-checking each project before acting, deferring while a
  reconcile runs, and holding sleeps and archives (not wakes) on battery
  with `resources.on_battery: defer`. Mode and thresholds apply on the
  next tick after a config edit. One log line per changed plan and one
  per action. The section is on the Config page and in
  `loctx config init` output. The decision is a pure `planLifecycle`
  function; the daemon's `LifecycleScheduler` keeps the last plan and
  last execution report for the CLI and UI (#596).
- Lifecycle commands, API and `/projects` surfaces (#596). New CLI verbs
  `loctx sleep|wake|archive|restore|pin|unpin [path]` and
  `loctx lifecycle [--json]`. `sleep`, `wake` of a sleeping project,
  `pin`, `unpin` and `lifecycle` work without a daemon (state only);
  `archive`, `restore` and `wake` of an archived project need one and say
  so. `wake`, `archive` and `restore` wait for the result and print the
  transition, how long it took, files re-embedded and how to undo it;
  `--no-wait` returns once the daemon accepts, and `--timeout <seconds>`
  (default 30 minutes) bounds the wait, exiting non-zero while the op
  keeps running in the daemon. A 409 exits 2. Without a daemon,
  `loctx search` notices never promise a wake: they name the index date
  and the `loctx wake` or `loctx restore` command instead. New HTTP
  routes `POST /api/projects/{sleep,wake,archive,restore,pin}`,
  `GET /api/lifecycle` and `POST /api/lifecycle/plan`; the long verbs
  check their preconditions first (`ProjectLifecycle.preflight`) and
  answer 202, and errors map to 404, 409, 507 or 503 with
  `{ error, detail }`. `/api/projects` rows gain the in-flight op,
  archive info, the scheduler's suggestion and the last result; the
  payload gains `archiveSizeBytes` and a `lifecycle` policy summary, and
  `/api/status` a `lifecycle` summary with a suggestion count.
  Activating an archived project now answers `restoring: true` with
  `queuedForIndex: false`. `/projects` shows `sleeping`, `archived`,
  `waking`, `archiving` and `restoring` badges (a sleeping project no
  longer reads `ready`), offers sleep, wake, archive (confirmed),
  restore and pin or unpin in the row menu, shows last use, a pin glyph
  and the archive size, lists suggestions with an apply button each in
  `suggest` mode, warns when the plan stays over the disk budget, and
  links to the lifecycle section of the Config page, which now scrolls
  to a `#cfg-…` anchor. `/search` and the project page's scoped search
  render lifecycle notices, and `loctx search` prints them to stderr in
  the same words. MCP `workspace_status` entries carry `lifecycle` and
  the result `lifecycleMode`; the `search_workspace` description
  documents `lifecycle`. A stdio MCP server serving from its own
  runtime forwards wake-on-use to a running daemon, at most once a
  minute per project, without failing or slowing the call.

### Changed

- The daemon's periodic reconcile reads its project list at the start of
  every pass (#593). A project activated from the web UI after boot is
  reconciled on the next pass instead of after a restart, a deactivated
  one stops being reconciled, and a daemon started with no active
  project now reconciles once one is activated. Interrupted rebuilds
  still go first, re-checked on every pass. Overlapping reconcile
  batches now queue instead of interleaving, so `/api/status` always
  describes one batch. Analyzer backfill skips deactivated projects.
  Shutdown stops every watcher, including ones attached after boot.

- `lizard`, `semgrep` and `ast-grep` run once per batch of files instead
  of once per file (#591). The enrichment queue groups waiting tasks
  with the same analyzer, project and effective config into one
  invocation of up to `analyzers.batch_size` files (new key, default
  50, 1 to 500, 1 = off; hot reload applies to tasks enqueued after the
  change). A backfill of N files now launches about N / 50 processes
  per tool: on 97 source files, lizard went from 97 processes and 7.9 s
  to 2 and 0.4 s, semgrep from 97 and 130 s to 2 and 3.5 s, ast-grep
  from 97 and 1.5 s to 2 and 0.1 s. Every file still gets its own
  enrichment row with the same payload as a per-file run. A lone task
  still runs on its own. A batch takes one concurrency slot, with a
  timeout of the per-task timeout plus 2 s per extra file, capped at 10
  times the per-task timeout. When a batch fails (non-zero exit,
  unparseable output, timeout), each file in it re-runs on its own.
  semgrep batches skip files deleted since they were queued and mark
  them failed. The queue now starts work on the next tick rather than
  inside `enqueue`, so a burst is fully queued before batches form.
- The daemon bounds its CPU and waits for mains power for background
  upkeep (#590). The local model's ONNX session now uses
  `embedding.threads` intra-op threads (new key, default 0 = half the
  cores, at least 1, up to 256; applies at the next model load), so an
  index pass no longer takes every core. Set it to the core count for
  the old throughput. `lizard`, `semgrep` and `ast-grep` run at
  below-normal priority. New key `resources.on_battery` (`defer` by
  default, or `normal`): on battery, periodic reconcile,
  auto-compaction, debounced health scoring and the startup analyzer
  backfill wait for mains and re-check every 2 minutes, with one log
  line when each kind defers and one when it resumes. The startup
  reconcile, watcher indexing, analyzer work from indexing, queries and
  anything user-triggered always run. The power source comes from
  `pmset -g batt` on macOS and `/sys/class/power_supply` on Linux;
  other platforms, and any probe failure, count as mains.
  `LOCTX_POWER_SOURCE=battery|mains` overrides the probe. `normal`
  never probes. `/api/status` adds `analyzers.deferred`.
- Runtimes boot without loading the embedding model, and release it
  when idle (#588). The dimension comes from the model registry, or
  from the `collections` row of an off-catalog model that has indexed
  before; only an off-catalog model never seen before still loads at
  boot. An untrusted model with outbound access blocked still fails at
  boot. New key `embedding.idle_unload_minutes` (default 10, 0 to 1440,
  0 = never): after that long with no embed call the ONNX session is
  disposed, and the next search or index reloads it (about 1 to 3 s for
  MiniLM on a warm cache). A dispose that hangs past its timeout turns
  idle unloading off for the process. `/api/status` adds
  `runtime.embeddingLoaded`, and the status page shows the model as
  loaded or unloaded. A registry entry whose dimension disagrees with
  the model now fails the first load with
  `EmbeddingDimensionMismatchError` instead of being masked.
- `loctx-mcp` (stdio) bridges to a running daemon (#589). When the
  data dir's lockfile names a daemon with an HTTP port, `tools/list`
  and `tools/call` are forwarded to its `/mcp` endpoint, so a stdio
  session loads no embedding model and opens no StateStore or LanceDB
  handle next to the daemon. With no daemon, the local runtime is now
  built on the first tool call instead of at connect. A call that hits
  a restarting daemon waits up to 10 s, retries once, then falls back
  to a local runtime; a daemon that reappears takes over on the next
  call. Bridged calls are logged by the daemon only. Relative `path`
  arguments resolve against the stdio process's cwd in both modes.
  `LOCTX_MCP_BRIDGE=0` forces standalone mode. See `docs/MCP.md`.
- Chunk text is stored once (#587), in a new SQLite `chunk_text` table.
  The Lance vector table drops its `document` column in place on first
  open (no re-embedding, no table copy), and `chunks_fts` becomes a
  contentless-delete FTS5 index keyed by `chunk_text.id`. Re-indexing a
  file and `find_usages` no longer scan the FTS table, and duplicate FTS
  rows that could return one chunk twice are gone. Upgrading (schema
  v13) rewrites the text and FTS index in one transaction and refuses
  to start, changing nothing, when the data dir's disk lacks headroom
  (about 1.7 times the live database). The first maintenance pass
  reclaims the space, most of it from the Lance table, which kept a
  second copy of every chunk's text.
- Duplicate detection stores winnowed windows in a dedicated
  `duplicate_windows` table instead of every stride-1 window inside
  `file_enrichments.payload_json` (#586). New key
  `analyzers.duplicates.winnow` (default 25, 1 to 200): any clone of at
  least `window_size + winnow - 1` tokens (74 at defaults) is still
  found; clones of 50 to 73 tokens are found only when a stored window
  falls inside them, and `winnow: 1` restores exhaustive matching.
  Groups count far fewer entries, since one long clone no longer yields
  a group per token offset, and duplicate hashes are 16 hex chars
  instead of 40. Upgrading (schema v12) drops the old payloads, the
  startup backfill re-derives them, and the first maintenance pass
  reclaims the space; results are partial until the backfill finishes.
- Periodic reconcile no longer re-reads the workspace (#585): passes
  skip files whose size and mtime match the index without opening
  them. Startup and one pass every
  `reconciliation.verify_interval_hours` (default 24, 0 = always hash)
  still hash contents; watcher events and `loctx index` always do.
- The maintenance pass (auto-compaction, the admin "compact" button)
  now also maintains SQLite (#582): sweeps orphaned rows, runs `VACUUM`
  when more than 20% of the file is free pages, and truncates the WAL.
  Reported bytes freed cover vectors and SQLite together.

### Fixed

- ast-grep no longer marks a file failed when it has an error-severity
  match (#591). ast-grep exits 1 in that case while still printing the
  full JSON result; loctx now stores those findings as a complete row.
  Exit 1 counts as success only when stdout is a valid match list with
  at least one error-level match; any other exit code, or empty or
  non-JSON output, still fails. Rows that failed this way are retried
  by the next startup backfill, which re-runs every file without a
  `complete` row. ast-grep findings are now sorted by line and rule,
  because the tool's own match order changes from run to run.
- SQLite WAL growth (#582): the WAL is capped at 64 MB and truncated on
  clean shutdown; it previously kept its high-water size indefinitely.
- Deleting a file or project now removes its analyzer enrichment rows
  (#583); existing orphans are swept by the next maintenance pass.
- The watcher reuses its cached ignore filter for each file event
  instead of rebuilding it from the ignore files every time (#584).
- Lizard complexity data is no longer empty (#598). The parser could
  not read the quoted, `name@from-to@file` CSV that lizard 1.23 and
  later emit, so every stored lizard result had no functions. The
  first daemon start after upgrading re-runs lizard on every file
  (analyzer version 2). Quality findings and Code Health scores will
  change: `quality/long-params` now uses lizard's parameter counts and
  `quality/deep-nesting` can escalate to a warning on high cyclomatic
  complexity.
- Projects whose folder was deleted, moved or sits on an unmounted
  volume are handled by the lifecycle and the analyzers (#616). The
  analyzer and code-health backfills skip them, so a boot no longer
  enqueues tasks that fail with `ENOENT`, and logs one line with the
  number of projects skipped. The same pass deletes the `failed`
  enrichment rows such projects already hold, so existing installs
  recover at the next start without a rebuild; the files are analyzed
  again once the folder is back. A deleted folder now cleans up its
  index on its own. New `lifecycle` settings: `missing_folder`
  (`archive`, the default; `purge`; `suggest`; `ignore`),
  `missing_grace_minutes` (60) and `missing_purge_after_days` (30, 0 =
  keep). With `archive`, a project whose folder has been missing for
  the grace is archived (reason `folder-missing`), restored when the
  folder comes back, and purged (archive file and record) once it has
  been missing for `missing_purge_after_days`; `purge` deletes the
  index at the grace instead; `suggest` lists an archive at once and
  acts on nothing; `ignore` does nothing. These actions run in
  `suggest` and `auto` mode alike, are not limited by the two archives
  per tick, keep the battery gating, and skip pinned projects; `mode:
  off` turns them off. A missing project is never slept or woken. The
  state DB moves to schema 16, which adds `projects.missing_since` (the
  first tick that saw the folder missing, so the grace survives daemon
  restarts) and `projects.archive_reason` (only a project archived
  while its folder was missing is restored when the folder comes back,
  not one archived for being idle). Every orphan plans as not opted
  in, so one whose folder still exists outside `workspace_roots` is
  never slept or woken, only archived by the idle rule for deactivated
  projects; its wake or restore in the daemon skips the watcher,
  reconcile and backfill. `loctx lifecycle` (table and `--json`, which
  gains `missing` and `outlook`) says what will happen and when
  (`archive in 43 min (folder-missing)`, `purge on 2026-12-31`),
  `/api/projects` orphan rows gain `optedIn`, and the Orphaned section
  of /projects marks these projects "folder missing" and offers archive
  and restore next to purge. The CLI lifecycle verbs accept the old
  path of a project whose folder is gone. Archive reads only the index; restore and wake of such a
  project bring the index back without a reconcile, watcher or analyzer
  backfill, and say so in a warning. Before this, restore ran a
  reconcile that removed every restored file because none existed on
  disk. An archive that cannot be used (another embedding model, a
  newer schema, a bad hash) is kept and the restore refused, since
  there is nothing to re-index from. When the archive file is gone as
  well, restore leaves the project awake and empty, without a pending
  rebuild, and says nothing was recoverable. The daemon logs one line per
  lifecycle transition with the project, states, archive size,
  duration, reason and, for a missing folder, how long it has been
  missing; the scheduler's own `: ok` line is gone.
- Index cleanup controls (#616). The dashboard gains an Index cleanup
  card and /projects the same panel: the projects whose folder is
  missing on one line with their index size and what the policy will
  do ("archives automatically in 43 min", "2 archived, deleted on …"),
  one "Archive all" and one "Delete all" button behind a single confirm
  each, apply buttons for the other pending suggestions, the archive
  total, the reclaimable size and the last reclaim. `POST
  /api/projects/bulk` (`{ verb: "archive" | "purge", paths }` or
  `{ verb, missing: true }`) queues several projects in one request and
  answers per project (accepted, or pinned, busy, not found); `GET
  /api/lifecycle/cleanup` feeds the panel. CLI: `loctx archive
  --missing` and `loctx purge --missing --force` with a summary line.
  After an archive or a purge, from a user, the scheduler or a bulk
  request, the daemon runs one maintenance pass (vector compaction and
  SQLite maintenance) about a minute after the last one, never during
  a reconcile or another pass, instead of waiting for the daily one;
  `/api/status` `maintenance.reclaimDueAt` says when.

## [0.7.0] - 2026-09-30

### Added

- Code Health score (#health): one 0–100 score per project, graded
  A–F, rolled up from the quality report by dimension — complexity,
  coupling, duplication, cohesion, documentation — each a
  severity-weighted finding density normalised by file count on a
  curve where a clean dimension is 100. Suppressions and the baseline
  apply, so accepting debt moves the score without moving the
  goalposts. Dimensions whose stored rules never ran (quality analyzer
  off) are dropped from the overall and said so in `notes`.
  - Scored automatically by the daemon once an index pass and its
    analyzers settle (debounced per project), persisted as a change-log
    of snapshots (schema v11 `project_health`), and published on the
    event bus so the UI refreshes.
  - `/projects` gains a code-health column ("B 84" with trend vs the
    previous snapshot); the inspect view gains a Code health card with
    per-dimension bars, history, and a "score now" button.
    `GET /api/projects/:id/health` (read-only) and
    `POST /api/projects/:id/health/recompute` back both; snapshots
    from an older scoring model read as unscored and are rescored at
    boot.
  - `loctx quality health [path]` prints the breakdown (`--json` for the
    model); `loctx index` now prints each project's score.
  - The MCP `quality_report` output carries `health`: the latest
    snapshot stamped `computedAt`, null (with a warning) until scored —
    the read-only tool never scores as a side effect.
- `loctx index` waits for the analyzer queue to drain before closing
  the store, so lizard/quality results from the pass are persisted
  instead of dropped ("result sink threw … not open").
- Per-project index size on `/projects`: each row shows its slice of
  the on-disk index as a human-readable size and a share of the total
  ("1.2 GB · 34% of index"), the page header shows the measured total,
  and deactivated rows show the bytes they still hold next to purge.
  Vectors live in shared per-model tables, so the per-project figure
  is the measured total attributed by chunk count; the shares sum to
  the total. Also on the project detail payload.

## [0.6.1] - 2026-09-29

### Security

- Dependency refresh: `pnpm audit --prod` went from 49 advisories (1
  critical, 16 high) to zero. `@huggingface/transformers` 3.8 → 4.3 —
  the 3.x line pins `sharp` to 0.34, which carries two high-severity
  libvips/libheif advisories, so the patched 0.35 line was unreachable
  for `npm install` users until the major bump; it also lifts
  `onnxruntime-node` 1.21 → 1.30 (drops the vulnerable `tar` 7.5.16)
  and `protobufjs`. In-range refresh for `undici`, `hono`,
  `@hono/node-server` (path traversal, GHSA-frvp-7c67-39w9),
  `react-router`, `@modelcontextprotocol/sdk` (`fast-uri`,
  `ip-address`, `qs`). The feature-extraction pipeline surface loctx
  uses (`pipeline()`, `pooling`/`normalize`/`truncation`, `tolist()`,
  `dispose()`) is unchanged in v4; verified end to end with a real
  model download, index, and search.

## [0.6.0] - 2026-09-28

### Added

- Quality suppressions + baseline (#566): a committed
  `.loctx-quality.yaml` (rule + path glob + required reason) and a
  `loctx quality baseline` accepted-debt snapshot put calibration in
  the user's hands. Suppressed findings are excluded from reports and
  rollups but always counted (`totals.suppressed` + a note — no silent
  caps); `include_suppressed` shows them. New CLI verbs
  `loctx quality report` / `loctx quality baseline`; the MCP
  `quality_report` tool and the web quality endpoint honor both files.

### Fixed

- Purge for deactivated projects: the `/projects` Inactive table now
  offers `purge` on deactivated rows, so the index a deactivated
  project keeps on disk can be removed from the UI. The deactivate
  dialog used to point at a purge action that only existed for
  orphaned rows. Never-activated rows have nothing to purge and get no
  menu; the Inactive copy now says which rows still hold data.
- "Index all" (`POST /api/index` with no path) re-activated every
  deactivated project: it indexed everything discovery found and the
  indexer flips whatever it touches back to active. It now scopes to
  active projects, matching `loctx index` and `/api/rebuild`.
- Playwright config: the fixture build ran again inside the worker
  process, wiping and re-indexing the data dir underneath the daemon
  already serving the tests. Setup now runs in the runner only.

## [0.5.0] - 2026-08-21

First release published to npm (`@loctx/core`, `@loctx/cli`,
`@loctx/mcp`, `@loctx/web`). Everything below — the full history since
the project started — ships in this version.

### Added

- Code-quality inference (#521): a heuristic rule pack runs at
  enrichment time (god-file, long parameter lists, deep nesting, wide
  fan-out, stale doc references) and cross-file rules run at query time
  over the index (high fan-in, extract-candidate, low cohesion,
  doc-drift). Findings persist per file, attach to search results by
  line-range overlap, and roll up into a severity-ranked report.
- `quality_report` and `find_literal` MCP tools — seven tools total.
- Semantic duplicate detection: embedding-similarity groups across
  files with diverse-member selection, on top of token-window
  duplicates. License-like files are excluded (calibration: the first
  dogfood run was 85% noise; the shipped rules are the corrected set).
- Admin UI for quality: per-project quality section with clickable
  rule tiles, a duplicates view, and analyzer provisioning on one tab.
- `loctx skills` — bundled, sanitized coding-practice skills
  (code-style, typescript, python) installable to the user-level agent
  skills directory. Plan-then-apply; never overwrites without --force.
- Offline retrieval-quality eval harness (`packages/eval`): versioned
  gold sets, TREC run files, Markdown reports; CI runs it on PRs that
  touch retrieval paths.
- npm distribution: `@loctx/core`, `@loctx/cli`, `@loctx/mcp`, and
  `@loctx/web` published to the registry; `npm install -g @loctx/cli`
  is the one-command install. (An unscoped `loctx` alias was attempted
  and dropped: npm's name-similarity filter rejects it.)

- Tree-sitter chunkers for Python, JavaScript, TypeScript/TSX, Go, Rust, Java. Markdown section chunker. Line-window fallback.
- Hybrid retrieval: LanceDB vector + SQLite FTS5 lexical, fused via reciprocal rank fusion. Config-driven `retrieval.mode`.
- Analyzer metadata at indexing time: imports, exports, calls, paramCount, hasAsync, maxNestingDepth, maxLoopDepth, riskyCalls. Surfaces in `SearchResult` as `analyzer` + `matchReasons` (symbol_match, import_match, call_match, risky_call_category, complexity_signal, async_match, exported).
- Symbol cross-references graph (`symbol_refs`). MCP tool `find_usages` returns def + call/import sites with file/line jump targets.
- Reconciliation: boot pass + periodic timer catches drift after daemon downtime. Schema v4 adds `projects.last_reconciled_at`.
- Live filter reload: `.loctxignore`, `.gitignore`, `.git/info/exclude` changes prune matching chunks within one debounce window. Secret-glob baseline survives `.loctxignore` negation.
- CLI: `index`, `search`, `start`, `stop`, `restart`, `status`, `watch`, `doctor`, `model {current|use|download}`, `config {show|init}`, `reset {project|index}`, `init`.
- Integrated daemon: watcher, Vite + React admin UI, MCP HTTP transport on one port. Single-instance lock per data dir.
- Five MCP tools over stdio (`loctx-mcp`) and HTTP (`/mcp`): `search_workspace`, `workspace_status`, `find_usages`, `find_duplicates`, `refresh_workspace`.
- Admin UI: status, projects, search, find-usages, doctor, models, config, admin, plus SSE event stream. Per-project pause / resume / recrawl / purge controls with a derived health badge.
- Background analyzer enrichment queue (#61) with bounded concurrency, content-hash dedupe, per-task timeout. Opt-in adapters: Lizard complexity (#62), duplicate-code detection (#65), Semgrep + ast-grep rule packs (#64). Results surface in search and the admin UI.
- Concept/refactor coverage mode (#72) expands top hits with callers, importers, and siblings via the symbol cross-reference graph.
- Project discovery markers (#81) honour `.git`, IDE config dirs, and build-system roots with configurable extra markers.
- Per-project watcher controls: pause / resume / recrawl / purge via CLI (`loctx pause/resume/recrawl/purge`), HTTP API, and the projects page.
- Nested `.gitignore` honored across the project tree. Adds `.cursorignore`, `.aiderignore`, and `.ignore` (same syntax) — AI- and tool-aware ignore signals.
- Font Awesome icons across the management surfaces (watcher badge, action buttons, doctor status).
- Workspace path aggregation: longest common workspace prefix shown once as a header; per-row paths render the suffix only.
- Privacy guardrails: outbound network gate, trusted-models persistence, safe-log helper that scrubs absolute paths and chunk content.
- `loctx doctor` covers config, storage, embedding identity, retrieval mode, reconciliation, RLIMIT_NOFILE.
- Retrieval eval harness with 51 curated queries across 11 categories. Hit@5 sentinel ≥ 80%.
- End-to-end coverage: integration tests for daemon startup, scenario tests over real `Runtime` + in-memory MCP transport, Playwright e2e for the admin UI.
- CI: GitHub Actions runs `npm run verify` per push and PR.

### Changed

- Structural cleanup driven by the tool's own quality report: god-files
  split across seven PRs with retrieval metrics and the chunk-boundary
  hash byte-identical before/after.
- Web stack: replaced Next.js with Vite + React (SPA) + Hono server. ~10× smaller install, faster cold start, no Webpack `Critical dependency` warnings. Embedded daemon mounts the built SPA + API + `/mcp` on `daemon.port` via `@hono/node-server`.
- Watcher: replaced `chokidar` with [`@parcel/watcher`](https://github.com/parcel-bundler/watcher). One native subscription per project root (FSEvents / inotify / ReadDirectoryChangesW) instead of pinning to chokidar 3's fsevents path.
- Default `daemon.hostname` is `127.0.0.1` (was `localhost`). Browsers don't rebind literal IPs.
- LanceDB writes serialise through a per-store mutex so the watcher + reconciler don't trip the "Too many concurrent writers" cap on workspaces with many active projects.
- Reconciliation runs on an exponential-backoff timer (`base × 2^N`, capped at 1h) instead of a fixed `setInterval` that retries failures every tick.
- `loctx model download <name> --use` switches `embedding.model` in the global config in the same command. Without `--use`, the CLI warns when the just-downloaded model isn't active.
- Development workflow switched from npm to **pnpm** (≥ 9). `pnpm-workspace.yaml` replaces the `workspaces` field; cross-workspace deps use `workspace:^` / `workspace:*`. CI + release workflows + lefthook + every doc updated. `pnpm` is required for builds (CONTRIBUTING.md has the `corepack` install snippet).
- Embedding-progress logs write to **stderr**, not stdout. Stdout is reserved for the JSONRPC channel when running as the stdio MCP server (`loctx-mcp`); any extra stdout write would corrupt the protocol mid-call.

### Fixed

- Eval corpus resolution no longer inherits `GIT_DIR`/`GIT_WORK_TREE`
  from git hooks, which broke pre-push verify from linked worktrees.
- `pnpm run merge:pr -- <n>` tolerates the literal `--` argument.
- `NetworkBlockedError` names the specific model that triggered the block, so users don't run `loctx model download` for the wrong name (#140).
- Nested `.gitignore` rules now scope to their subdirectory; previously they were either silently dropped or applied workspace-wide.
- SSE heartbeat in `/api/events` no longer crashes the daemon when a client disconnects mid-tick.
- macOS `/var` vs `/private/var` symlink mismatch in `ProjectId` hashing. `realpathSync` in discovery and the searcher's path resolver.
- Concurrent first-callers no longer race `createEmptyTable` and throw "Table already exists"; `VectorStore.ready()` memoises the open Promise.

### Security

- Host + Origin guard middleware on every `/api/*` and `/mcp` request — rejects DNS-rebinding and CSRF attempts from any webpage the user visits. Static assets stay public.
- `analyzers.{lizard,semgrep,astGrep}.command` honored from the global config only; project-level `.loctx.yaml` overrides for these leaves are refused. Prevents `cd hostile-repo && loctx index` from swapping the binary.
- `stopActiveDaemon` verifies the lockfile's PID points at a `loctx` process (`ps -p`) before sending SIGKILL, refusing tampered lockfiles that aim the signal at another process.
- Outbound allowlist resets after `/api/models/download` finishes — never left open past the explicit user-triggered fetch.
- Privacy and security policy surface: [docs/PRIVACY.md](docs/PRIVACY.md), [SECURITY.md](SECURITY.md), and a "Security model" section in the README.
- Outbound network calls require per-process opt-in via the egress gate. Trusted-models persistence means the daemon does not re-prompt for downloaded models.

[Unreleased]: https://github.com/alex4u2nv/loctx/compare/v0.7.0...HEAD
[0.7.0]: https://github.com/alex4u2nv/loctx/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/alex4u2nv/loctx/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/alex4u2nv/loctx/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/alex4u2nv/loctx/releases/tag/v0.5.0
