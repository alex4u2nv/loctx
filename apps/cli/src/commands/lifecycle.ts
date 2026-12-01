/**
 * Project lifecycle verbs (#596): `sleep`, `wake`, `archive`, `restore`,
 * `pin`, `unpin` and `lifecycle`.
 *
 * `sleep`, `wake` (of a sleeping project), `pin`, `unpin` and
 * `lifecycle` work without a daemon by changing or reading state only.
 * `archive`, `restore` and the wake of an archived project need the
 * daemon (the single writer the archive's crash model assumes) and say
 * so. The long verbs wait for the daemon's result unless `--no-wait`.
 */

import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  buildPlanInput,
  DAY_MS,
  type DaemonClient,
  DaemonHttpError,
  idleMsOf,
  type LifecyclePlan,
  makeProject,
  missingOutlookOf,
  type Project,
  type ProjectRecord,
  planLifecycle,
  readActiveDaemon,
  type StateRuntime,
} from "@loctx/core";
import { type Command, InvalidArgumentError } from "commander";
import {
  EXIT,
  fail,
  getCtx,
  loadConfigOrFail,
  noProjectMarkerError,
  resolveCommandPath,
} from "../lib/context.js";
import {
  DaemonGoneError,
  DEFAULT_LIFECYCLE_WAIT_MS,
  fetchLifecycleRow,
  type LifecycleFailureView,
  type LifecycleResultView,
  type LifecycleRowView,
  LifecycleWaitTimeout,
  waitForLifecycle,
  withDaemonClient,
  withDaemonOrLocal,
} from "../lib/daemon-io.js";

type LongVerb = "wake" | "archive" | "restore";

interface Accepted {
  readonly accepted: true;
  readonly project: { readonly id: string; readonly name: string; readonly root: string };
  readonly verb: LongVerb;
  readonly acceptedAt: string;
}

/**
 * A path that no longer exists, canonicalized like a recorded root: the
 * nearest existing ancestor realpath'd (macOS `/var` → `/private/var`),
 * the vanished tail appended. `makeProject` alone falls back to plain
 * `resolve` here, which gives another project id.
 */
function canonicalGone(path: string): string {
  const tail: string[] = [];
  let dir = resolve(path);
  while (!existsSync(dir) && dirname(dir) !== dir) {
    tail.unshift(basename(dir));
    dir = dirname(dir);
  }
  try {
    return join(realpathSync(dir), ...tail);
  } catch {
    return resolve(path);
  }
}

/**
 * PATH → project. A path that no longer exists (#616) is taken as a
 * recorded project's root as-is: the marker walk would find nothing
 * there, or worse a parent project. The daemon or state then answers
 * `not_found` when no project was recorded at that root.
 */
function projectOrFail(verb: string, path: string | undefined): Project {
  if (path !== undefined && !existsSync(resolve(path))) return makeProject(canonicalGone(path));
  const project = resolveCommandPath(path);
  if (project === null) noProjectMarkerError(verb, path);
  return project;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** exp).toFixed(exp >= 2 ? 1 : 0)} ${units[exp]}`;
}

function seconds(from: string, to: string): string {
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) ? `${(Math.max(0, ms) / 1000).toFixed(1)}s` : "?s";
}

/** How to undo each transition, printed after it (destructive-feeling ones above all). */
function undoHint(verb: LifecycleResultView["verb"], root: string): string {
  if (verb === "archive") {
    return ` Its files are not searched until restored; undo with \`loctx restore ${root}\` (no re-embedding).`;
  }
  if (verb === "sleep") {
    return ` No watcher or periodic work; \`loctx wake ${root}\` or a scoped query brings it back.`;
  }
  return "";
}

/** The result lines on stderr; returns the exit code. */
function printResult(
  verb: string,
  name: string,
  root: string,
  r: LifecycleResultView | LifecycleFailureView,
): number {
  const tag = `[loctx ${verb}]`;
  if (!r.ok) {
    console.error(`${tag} ${name}: ${r.verb} failed: ${r.error}`);
    return EXIT.error;
  }
  // No reconcile ran (#616: the folder is gone too): the warning says what happened.
  if (r.fallback !== null && r.reindexed !== null) {
    console.error(`${tag} ${name}: archive unusable (${r.fallback}); re-indexing from disk`);
  }
  const detail = [
    r.archiveBytes !== null ? `${formatBytes(r.archiveBytes)} archive` : null,
    r.reindexed !== null ? `${r.reindexed} files re-embedded` : null,
  ].filter((d): d is string => d !== null);
  const suffix = detail.length > 0 ? `, ${detail.join(", ")}` : "";
  console.error(
    `${tag} ${name}: ${r.from} → ${r.to}${suffix} (${seconds(r.startedAt, r.finishedAt)}).${undoHint(r.verb, root)}`,
  );
  for (const w of r.warnings) console.error(`${tag} warning: ${w}`);
  return EXIT.ok;
}

/**
 * A daemon lifecycle error (`{ error, detail }`, #596 R5) as one line;
 * 409 exits `EXIT.conflict`, anything else `EXIT.error`. Non-HTTP
 * errors rethrow to the shared handler.
 */
function failFromDaemon(verb: string, name: string, err: unknown): never {
  if (!(err instanceof DaemonHttpError)) throw err;
  let detail = err.body;
  try {
    const body = JSON.parse(err.body) as { error?: string; detail?: string };
    detail = body.detail !== undefined ? `${body.detail} (${body.error ?? err.status})` : err.body;
  } catch {
    // Not JSON: print the raw body.
  }
  fail(`[loctx ${verb}] ${name}: ${detail}`, err.status === 409 ? EXIT.conflict : EXIT.error);
}

/** `archive` / `restore`: refuse up front without a daemon, naming the verb (R2). */
function requireDaemon(verb: string): void {
  const config = loadConfigOrFail(getCtx());
  if (readActiveDaemon(config.paths.dataDir) === null) {
    fail(`[loctx ${verb}] ${verb} needs a running daemon (\`loctx start\`).`);
  }
}

interface WaitOptions {
  readonly wait: boolean;
  readonly timeoutMs: number;
}

/** `--timeout <seconds>`: a positive number, else a usage error. */
function parseTimeoutSeconds(raw: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new InvalidArgumentError("expected a positive number of seconds.");
  }
  return n;
}

const TIMEOUT_HELP = `Stop waiting after this many seconds; the daemon keeps going (default ${DEFAULT_LIFECYCLE_WAIT_MS / 1000}).`;

/**
 * POST a long verb, then wait (R3). Ctrl-C stops waiting only; the
 * daemon finishes the op, and the CLI says so before exiting.
 */
async function runLong(
  client: DaemonClient,
  verb: LongVerb,
  project: Project,
  opts: WaitOptions,
): Promise<void> {
  let accepted: Accepted;
  try {
    accepted = await client.post<Accepted>(`/api/projects/${verb}`, { path: project.root });
  } catch (err) {
    failFromDaemon(verb, project.name, err);
  }
  const ran = accepted.verb;
  const tag = `[loctx ${verb}]`;
  if (!opts.wait) {
    console.error(
      `${tag} ${project.name}: ${ran} accepted; the daemon runs it in the background. Follow with \`loctx lifecycle\`.`,
    );
    return;
  }
  if (ran !== verb) console.error(`${tag} ${project.name} is archived; restoring it.`);
  const onInterrupt = (): void => {
    console.error(
      `\n${tag} stopped waiting; the daemon finishes the ${ran} of ${project.name} on its own. Check with \`loctx lifecycle\`.`,
    );
    process.exit(130);
  };
  process.once("SIGINT", onInterrupt);
  let result: LifecycleResultView | LifecycleFailureView | null;
  try {
    // The daemon's id: it derives it from the confined (realpath'd) root.
    result = await waitForLifecycle(client, accepted.project.id, {
      since: accepted.acceptedAt,
      timeoutMs: opts.timeoutMs,
    });
  } catch (err) {
    if (err instanceof LifecycleWaitTimeout) {
      fail(
        `${tag} ${project.name}: stopped waiting after ${Math.round(err.timeoutMs / 1000)}s; the ${ran} is still running in the daemon. ` +
          "Check it with `loctx lifecycle`, or wait longer with `--timeout <seconds>`.",
      );
    }
    if (!(err instanceof DaemonGoneError)) throw err;
    fail(
      `${tag} the daemon went away while ${project.name} was being ${ran === "archive" ? "archived" : ran === "restore" ? "restored" : "woken"}. ` +
        "Its next start finishes or rolls back the op; check with `loctx lifecycle` afterwards.",
    );
  } finally {
    process.removeListener("SIGINT", onInterrupt);
  }
  if (result === null) {
    console.error(`${tag} ${project.name}: already awake; nothing to do.`);
    return;
  }
  process.exitCode = printResult(verb, project.name, project.root, result);
}

// ---- #616: every project whose folder is missing ----------------------

interface BulkItem {
  readonly root: string;
  readonly id: string | null;
  readonly name: string | null;
  readonly accepted: boolean;
  readonly error: string | null;
  readonly detail: string | null;
  readonly bytes: number;
}

/**
 * `loctx archive --missing` / `loctx purge --missing --force`: one bulk
 * request for every project whose folder is missing, then (unless
 * `--no-wait`) wait for each accepted project and print one summary line
 * with the count and bytes. Pinned projects are skipped and named.
 */
export async function runMissingBulk(
  client: DaemonClient,
  verb: "archive" | "purge",
  opts: WaitOptions,
): Promise<void> {
  const tag = `[loctx ${verb}]`;
  let res: { readonly acceptedAt: string; readonly results: ReadonlyArray<BulkItem> };
  try {
    res = await client.post("/api/projects/bulk", { verb, missing: true });
  } catch (err) {
    failFromDaemon(verb, "--missing", err);
  }
  const label = (r: BulkItem): string => r.name ?? r.root;
  if (res.results.length === 0) {
    console.error(`${tag} no project folder is missing; nothing to ${verb}.`);
    return;
  }
  const refused = res.results.filter((r) => !r.accepted);
  const pinned = refused.filter((r) => r.error === "pinned");
  for (const r of refused.filter((x) => x.error !== "pinned")) {
    console.error(`${tag} ${label(r)}: not ${verb}d: ${r.detail ?? r.error}`);
  }
  const accepted = res.results.filter((r) => r.accepted && r.id !== null);
  const total = accepted.reduce((sum, r) => sum + r.bytes, 0);
  const skipped = pinned.length > 0 ? `; skipped pinned: ${pinned.map(label).join(", ")}` : "";
  if (!opts.wait || accepted.length === 0) {
    console.error(
      `${tag} ${accepted.length} project(s) whose folder is missing accepted (${formatBytes(total)})${skipped}.` +
        (accepted.length > 0
          ? " The daemon runs them in the background; follow with `loctx lifecycle`."
          : ""),
    );
    if (refused.length > pinned.length) process.exitCode = EXIT.error;
    return;
  }
  const started = Date.now();
  const deadline = started + opts.timeoutMs;
  let done = 0;
  let archiveBytes = 0;
  const failed: string[] = [];
  for (const r of accepted) {
    const id = r.id as string;
    const left = deadline - Date.now();
    if (left <= 0) break;
    try {
      if (verb === "archive") {
        const out = await waitForLifecycle(client, id, { since: res.acceptedAt, timeoutMs: left });
        if (out !== null && !out.ok) failed.push(`${label(r)}: ${out.error}`);
        else {
          done += 1;
          archiveBytes += out?.ok === true ? (out.archiveBytes ?? 0) : 0;
        }
      } else {
        // A purged project is gone from /api/projects.
        for (;;) {
          if ((await fetchLifecycleRow(client, id)) === null) break;
          if (Date.now() >= deadline) throw new LifecycleWaitTimeout(opts.timeoutMs);
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        done += 1;
      }
    } catch (err) {
      if (err instanceof LifecycleWaitTimeout) break;
      throw err;
    }
  }
  for (const f of failed) console.error(`${tag} failed: ${f}`);
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  const result =
    verb === "archive"
      ? `archived ${done} of ${accepted.length} project(s) whose folder is missing: ${formatBytes(total)} of index into ${formatBytes(archiveBytes)} of archives`
      : `purged ${done} of ${accepted.length} project(s) whose folder is missing: ${formatBytes(total)} freed`;
  console.error(`${tag} ${result} (${secs}s)${skipped}.`);
  if (done < accepted.length && failed.length === 0) {
    console.error(
      `${tag} stopped waiting after ${Math.round(opts.timeoutMs / 1000)}s; the daemon finishes the rest. Check with \`loctx lifecycle\`.`,
    );
  }
  if (failed.length > 0 || refused.length > pinned.length) process.exitCode = EXIT.error;
}

// ---- no-daemon paths ---------------------------------------------------

/** Why a state-only sleep / wake cannot run, with its exit code; null when it can. */
function localRefusal(
  rec: ProjectRecord | null,
  verb: "sleep" | "wake",
): { readonly message: string; readonly code: number } | null {
  if (rec === null) {
    return { message: "no state row; activate it first (`loctx activate`).", code: EXIT.error };
  }
  if (!rec.active) return { message: "not activated (`loctx activate`).", code: EXIT.conflict };
  if (rec.lifecycleOp !== null) {
    return { message: `${rec.lifecycleOp} in progress.`, code: EXIT.conflict };
  }
  if (verb === "sleep" && rec.lifecycle !== "awake") {
    return { message: `is ${rec.lifecycle}, not awake.`, code: EXIT.conflict };
  }
  if (verb === "wake" && rec.lifecycle === "archived") {
    return {
      message: "is archived; restore needs a running daemon (`loctx start`).",
      code: EXIT.error,
    };
  }
  return null;
}

/** State-only sleep / wake (R2): flips the row; the next daemon boot attaches and reconciles. */
function localTransition(runtime: StateRuntime, verb: "sleep" | "wake", project: Project): void {
  const tag = `[loctx ${verb}]`;
  const rec = runtime.state.getProjectRecord(project.id);
  const refusal = localRefusal(rec, verb);
  if (refusal !== null) {
    console.error(`${tag} ${project.name}: ${refusal.message}`);
    process.exitCode = refusal.code;
  } else if (verb === "sleep") {
    runtime.state.setProjectLifecycle(project.id, "sleeping", new Date());
    console.error(
      `${tag} ${project.name}: awake → sleeping (no daemon; state only).${undoHint("sleep", project.root)}`,
    );
  } else if (rec?.lifecycle === "awake") {
    console.error(`${tag} ${project.name}: already awake; nothing to do.`);
  } else {
    runtime.state.setProjectLifecycle(project.id, "awake", new Date());
    console.error(
      `${tag} ${project.name}: sleeping → awake (no daemon; state only). The next \`loctx start\` attaches its watcher and catches up.`,
    );
  }
}

// ---- loctx lifecycle ---------------------------------------------------

interface PolicyLine {
  readonly mode: string;
  readonly sleepAfterDays: number;
  readonly archiveAfterDays: number;
  readonly diskBudgetMb: number;
  readonly footprintBytes: number;
  readonly budgetBytes: number | null;
  readonly overBudget: boolean;
  /** #616; absent from an older daemon. */
  readonly missingFolder?: string;
  readonly missingGraceMinutes?: number;
  readonly missingPurgeAfterDays?: number;
}

interface ProjectLine {
  readonly id: string;
  readonly name: string;
  readonly root: string;
  readonly optedIn: boolean;
  /** #616: the recorded root is not an existing directory. */
  readonly missing: boolean;
  readonly state: string;
  readonly op: string | null;
  readonly pinned: boolean;
  readonly lastActivityAt: string | null;
  readonly idleDays: number;
  readonly archiveBytes: number | null;
  readonly suggestion: { readonly verb: string; readonly reason: string } | null;
  /** #616: what the missing-folder policy will do and when (`at` null: suggested only). */
  readonly outlook: {
    readonly verb: string;
    readonly reason: string;
    readonly at: string | null;
  } | null;
}

/** `archive in 43 min (folder-missing)`, `purge on 2026-12-31 (missing-retention)`. */
export function outlookText(
  o: { readonly verb: string; readonly reason: string; readonly at: string | null },
  now: Date,
): string {
  if (o.at === null) return `${o.verb} (${o.reason})`;
  const ms = Date.parse(o.at) - now.getTime();
  const when =
    !Number.isFinite(ms) || ms <= 0
      ? "due"
      : ms < 60 * 60_000
        ? `in ${Math.max(1, Math.ceil(ms / 60_000))} min`
        : ms < 48 * 60 * 60_000
          ? `in ${Math.round(ms / (60 * 60_000))} h`
          : `on ${o.at.slice(0, 10)}`;
  return `${o.verb} ${when} (${o.reason})`;
}

interface LifecycleReport {
  readonly policy: PolicyLine;
  readonly plan: unknown;
  readonly projects: ReadonlyArray<ProjectLine>;
}

function idleDays(lastActivityAt: string | null, changedAt: string | null, now: Date): number {
  return Math.floor(idleMsOf({ lastActivityAt, lifecycleChangedAt: changedAt }, now) / DAY_MS);
}

function printReport(report: LifecycleReport): void {
  const now = new Date();
  const header = ["project", "state", "pin", "idle", "archive", "suggestion"];
  const marks = (p: ProjectLine): string => {
    const m = [p.optedIn ? null : "inactive", p.missing ? "folder missing" : null].filter(
      (s): s is string => s !== null,
    );
    return m.length > 0 ? `${p.name} (${m.join(", ")})` : p.name;
  };
  const rows = report.projects.map((p) => [
    marks(p),
    p.op !== null ? `${p.state} (${p.op})` : p.state,
    p.pinned ? "pinned" : "",
    `${p.idleDays} d`,
    p.archiveBytes !== null ? formatBytes(p.archiveBytes) : "",
    p.outlook !== null
      ? outlookText(p.outlook, now)
      : p.suggestion !== null
        ? `${p.suggestion.verb} (${p.suggestion.reason})`
        : "",
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: ReadonlyArray<string>): string =>
    cells
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  console.log(line(header));
  for (const r of rows) console.log(line(r));
  const p = report.policy;
  const days = (n: number): string => (n > 0 ? `${n} d` : "never");
  const budget =
    p.budgetBytes !== null
      ? `budget ${formatBytes(p.budgetBytes)}${p.overBudget ? " (over budget)" : ""}`
      : "budget off";
  console.log(
    `\npolicy: ${p.mode} · sleep after ${days(p.sleepAfterDays)} · archive after ${days(p.archiveAfterDays)} · ${budget} · footprint ${formatBytes(p.footprintBytes)}`,
  );
  if (p.missingFolder !== undefined) {
    const keep =
      p.missingFolder === "archive" ? `, purge after ${days(p.missingPurgeAfterDays ?? 0)}` : "";
    console.log(
      `missing folders: ${p.missingFolder}${p.missingFolder === "archive" || p.missingFolder === "purge" ? ` after ${p.missingGraceMinutes ?? 0} min` : ""}${keep}${p.mode === "off" ? " (off: lifecycle mode is off)" : ""}`,
    );
  }
  console.log("Change it with `loctx config` or on the admin UI's Config page (Lifecycle).");
}

interface DaemonProjectsRow {
  readonly id: string;
  readonly name: string;
  readonly root: string;
  readonly lifecycle: LifecycleRowView | null;
  /** Orphan rows only (#616). */
  readonly rootExists?: boolean;
  readonly optedIn?: boolean;
}

async function reportViaDaemon(client: DaemonClient): Promise<LifecycleReport> {
  const [lc, projects, cleanup] = await Promise.all([
    client.get<{ policy: PolicyLine; plan: unknown }>("/api/lifecycle"),
    client.get<{
      active: ReadonlyArray<DaemonProjectsRow>;
      inactive: ReadonlyArray<DaemonProjectsRow>;
      orphaned?: ReadonlyArray<DaemonProjectsRow>;
    }>("/api/projects"),
    // #616: an older daemon has no cleanup route; no outlook then.
    client
      .get<{ missing: ReadonlyArray<{ id: string; outlook: ProjectLine["outlook"] }> }>(
        "/api/lifecycle/cleanup",
      )
      .catch(() => ({ missing: [] })),
  ]);
  const outlooks = new Map(cleanup.missing.map((m) => [m.id, m.outlook]));
  const now = new Date();
  const line = (r: DaemonProjectsRow, optedIn: boolean): ProjectLine[] => {
    const l = r.lifecycle;
    if (l === null) return [];
    return [
      {
        id: r.id,
        name: r.name,
        root: r.root,
        optedIn,
        missing: r.rootExists === false,
        state: l.state,
        op: l.op,
        pinned: l.pinned,
        lastActivityAt: l.lastActivityAt,
        idleDays: idleDays(l.lastActivityAt, l.changedAt, now),
        archiveBytes: l.archive?.bytes ?? null,
        suggestion:
          l.suggestion !== null ? { verb: l.suggestion.verb, reason: l.suggestion.reason } : null,
        outlook: outlooks.get(r.id) ?? null,
      },
    ];
  };
  return {
    policy: lc.policy,
    plan: lc.plan,
    projects: [
      ...projects.active.flatMap((r) => line(r, true)),
      ...projects.inactive.flatMap((r) => line(r, false)),
      // Orphans (#616); an older daemon sends no `optedIn`.
      ...(projects.orphaned ?? []).flatMap((r) => line(r, r.optedIn ?? true)),
    ],
  };
}

/** No daemon: plan over a state runtime; `busy` comes from persisted fields only. */
function reportLocally(runtime: StateRuntime): LifecycleReport {
  const now = new Date();
  const policy = runtime.config.lifecycle;
  const input = buildPlanInput(
    {
      lifecycle: { inflight: () => [] },
      state: runtime.state,
      discovery: runtime.discovery,
      reconciler: {
        status: () => ({ running: false, currentProjectId: null }),
      } as unknown as Parameters<typeof buildPlanInput>[0]["reconciler"],
      policy: () => policy,
      paths: runtime.config.paths,
    },
    now,
  );
  const plan: LifecyclePlan = planLifecycle(input);
  const actions = new Map(plan.actions.map((a) => [a.projectId as string, a]));
  const records = new Map<string, ProjectRecord>(
    runtime.state.listProjects().map((r) => [r.id, r]),
  );
  const projects = input.candidates.flatMap((c): ProjectLine[] => {
    const rec = records.get(c.id);
    if (rec === undefined) return [];
    const a = actions.get(c.id);
    return [
      {
        id: rec.id,
        name: rec.name,
        root: rec.root,
        optedIn: rec.active,
        missing: c.missing,
        state: rec.lifecycle,
        op: rec.lifecycleOp,
        pinned: rec.pinned,
        lastActivityAt: rec.lastActivityAt,
        idleDays: idleDays(rec.lastActivityAt, rec.lifecycleChangedAt, now),
        archiveBytes: rec.archiveBytes,
        suggestion: a !== undefined ? { verb: a.verb, reason: a.reason } : null,
        outlook: missingOutlookOf(c, policy, now),
      },
    ];
  });
  return {
    policy: {
      mode: policy.mode,
      sleepAfterDays: policy.sleepAfterDays,
      archiveAfterDays: policy.archiveAfterDays,
      diskBudgetMb: policy.diskBudgetMb,
      missingFolder: policy.missingFolder,
      missingGraceMinutes: policy.missingGraceMinutes,
      missingPurgeAfterDays: policy.missingPurgeAfterDays,
      footprintBytes: plan.footprintBytes,
      budgetBytes: plan.budgetBytes,
      overBudget: plan.overBudget,
    },
    plan,
    projects,
  };
}

// ---- registration ------------------------------------------------------

interface CliWaitOptions {
  readonly wait: boolean;
  readonly timeout?: number;
}

function waitOptions(opts: CliWaitOptions): WaitOptions {
  return {
    wait: opts.wait,
    timeoutMs: opts.timeout !== undefined ? opts.timeout * 1000 : DEFAULT_LIFECYCLE_WAIT_MS,
  };
}

export function registerProjectLifecycle(program: Command): void {
  program
    .command("sleep [path]")
    .description(
      "Put the project at PATH (or containing cwd) to sleep: no watcher or periodic work, still searchable. " +
        "Works without a daemon (state only).",
    )
    .action(async (path: string | undefined) => {
      const project = projectOrFail("sleep", path);
      await withDaemonOrLocal({
        localRuntime: "state",
        viaDaemon: async (client) => {
          let r: { result: LifecycleResultView };
          try {
            r = await client.post("/api/projects/sleep", { path: project.root });
          } catch (err) {
            failFromDaemon("sleep", project.name, err);
          }
          printResult("sleep", project.name, project.root, r.result);
        },
        viaLocal: async (runtime) => localTransition(runtime, "sleep", project),
      });
    });

  program
    .command("wake [path]")
    .description(
      "Wake the project at PATH (or containing cwd); an archived project is restored. " +
        "Waits for the daemon's result unless --no-wait. Without a daemon, a sleeping project is marked awake (state only); " +
        "an archived one needs the daemon.",
    )
    .option("--no-wait", "Return once the daemon accepts the request.")
    .option("--timeout <seconds>", TIMEOUT_HELP, parseTimeoutSeconds)
    .action(async (path: string | undefined, opts: CliWaitOptions) => {
      const project = projectOrFail("wake", path);
      await withDaemonOrLocal({
        localRuntime: "state",
        viaDaemon: (client) => runLong(client, "wake", project, waitOptions(opts)),
        viaLocal: async (runtime) => localTransition(runtime, "wake", project),
      });
    });

  for (const verb of ["archive", "restore"] as const) {
    const cmd = program
      .command(`${verb} [path]`)
      .description(
        verb === "archive"
          ? "Archive the project at PATH (or containing cwd): compress its index to one file and free the rest. " +
              "Reversible with `loctx restore` (no re-embedding). With --missing, every project whose folder is missing. " +
              "Requires a running daemon; waits unless --no-wait."
          : "Restore an archived project at PATH (or containing cwd) without re-embedding unchanged files. " +
              "Requires a running daemon; waits unless --no-wait.",
      )
      .option("--no-wait", "Return once the daemon accepts the request.")
      .option("--timeout <seconds>", TIMEOUT_HELP, parseTimeoutSeconds);
    if (verb === "archive") {
      cmd.option(
        "--missing",
        "Archive every project whose folder is missing (pinned ones skipped).",
      );
    }
    cmd.action(
      async (path: string | undefined, opts: CliWaitOptions & { readonly missing?: boolean }) => {
        if (opts.missing === true) {
          if (path !== undefined) fail(`[loctx ${verb}] pass a PATH or --missing, not both.`);
          requireDaemon(verb);
          await withDaemonClient((client) => runMissingBulk(client, "archive", waitOptions(opts)));
          return;
        }
        const project = projectOrFail(verb, path);
        requireDaemon(verb);
        await withDaemonClient((client) => runLong(client, verb, project, waitOptions(opts)));
      },
    );
  }

  for (const verb of ["pin", "unpin"] as const) {
    const pinned = verb === "pin";
    program
      .command(`${verb} [path]`)
      .description(
        pinned
          ? "Pin the project at PATH (or containing cwd): exempt it from automatic sleep and archive."
          : "Unpin the project at PATH (or containing cwd).",
      )
      .action(async (path: string | undefined) => {
        const project = projectOrFail(verb, path);
        const tag = `[loctx ${verb}]`;
        const done = pinned
          ? "pinned; automatic sleep and archive skip it."
          : "unpinned; the lifecycle policy applies again.";
        await withDaemonOrLocal({
          localRuntime: "state",
          viaDaemon: async (client) => {
            try {
              await client.post("/api/projects/pin", { path: project.root, pinned });
            } catch (err) {
              failFromDaemon(verb, project.name, err);
            }
            console.error(`${tag} ${project.name}: ${done}`);
          },
          viaLocal: async (runtime) => {
            if (!runtime.state.setProjectPinned(project.id, pinned)) {
              console.error(`${tag} ${project.name}: no state row; activate it first.`);
              process.exitCode = EXIT.error;
              return;
            }
            console.error(`${tag} ${project.name}: ${done}`);
          },
        });
      });
  }

  program
    .command("lifecycle")
    .description(
      "Show each project's lifecycle state, pin, idle days, archive size and the policy's suggestion.",
    )
    .option("--json", "Print { policy, plan, projects } as JSON.", false)
    .action(async (opts: { json: boolean }) => {
      const print = (report: LifecycleReport): void => {
        if (opts.json) console.log(JSON.stringify(report, null, 2));
        else printReport(report);
      };
      await withDaemonOrLocal({
        localRuntime: "state",
        viaDaemon: async (client) => print(await reportViaDaemon(client)),
        viaLocal: async (runtime) => print(reportLocally(runtime)),
      });
    });
}
