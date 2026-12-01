/**
 * End-to-end CLI scenarios (#99).
 *
 * Walks user-shaped command sequences and asserts each step's exit code,
 * stdout/stderr, and observable filesystem state. Spawns the compiled
 * `loctx` binary (apps/cli/dist/cli.js) the same way a real install
 * would invoke it.
 *
 * Hermetic by default: every test gets a fresh tmp workspace, isolated
 * data + config dirs, and uses FakeEmbeddingProvider so no network
 * traffic happens. The optional 'real-network smoke' scenario at the
 * bottom downloads a real model and runs `index → search` against it
 * — gated by `LOCTX_E2E_NETWORK=1` so CI doesn't pull ~90 MB on every
 * run.
 *
 * Requires the workspace to have been built first (`npm run build`).
 */

import { type ChildProcess, type SpawnSyncReturns, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CLI_PATH = resolve(__dirname, "..", "..", "dist", "cli.js");

interface CtxPaths {
  readonly workspace: string;
  readonly project: string;
  readonly data: string;
  readonly cfg: string;
}

let ctx: CtxPaths;

beforeEach(() => {
  const workspace = mkdtempSync(join(tmpdir(), "loctx-scenario-"));
  const project = join(workspace, "demo");
  const data = join(workspace, "data");
  const cfg = join(workspace, "cfg");
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(join(project, ".git"), { recursive: true });
  mkdirSync(data, { recursive: true });
  mkdirSync(cfg, { recursive: true });

  writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n", "utf-8");
  writeFileSync(
    join(project, "src", "auth.ts"),
    [
      "// Authentication helpers. Verify a bearer token and return a session.",
      "",
      "export async function authenticate(token: string) {",
      "  if (!token) throw new Error('missing bearer token for authentication');",
      "  return { userId: token, role: 'user' };",
      "}",
    ].join("\n"),
    "utf-8",
  );
  writeFileSync(
    join(project, "src", "rate-limit.ts"),
    [
      "// Rate limiter middleware. Throttles requests per source.",
      "",
      "export function rateLimit(opts: { perMinute: number }) {",
      "  const counts = new Map<string, number>();",
      "  return (key: string) => {",
      "    const n = (counts.get(key) ?? 0) + 1;",
      "    counts.set(key, n);",
      "    return n <= opts.perMinute;",
      "  };",
      "}",
    ].join("\n"),
    "utf-8",
  );

  ctx = Object.freeze({ workspace, project, data, cfg });
});

afterEach(() => {
  if (ctx?.workspace !== undefined) rmSync(ctx.workspace, { recursive: true, force: true });
});

/** Run the built CLI with isolated data + fake embeddings. Captures everything. */
function runCli(
  args: ReadonlyArray<string>,
  extraEnv: Record<string, string> = {},
  cwd?: string,
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf-8",
    ...(cwd !== undefined ? { cwd } : {}),
    env: {
      ...process.env,
      LOCTX_DATA_DIR: ctx.data,
      LOCTX_CONFIG_DIR: ctx.cfg,
      LOCTX_EMBEDDING_PROVIDER: "fake",
      ...extraEnv,
    },
  });
}

describe("loctx CLI: hermetic full-flow scenario", () => {
  it("index → search → doctor: indexes a project, finds a chunk, reports healthy", () => {
    // 1. Index the demo project.
    const indexed = runCli(["index", ctx.project]);
    expect(indexed.status).toBe(0);
    expect(indexed.stdout).toContain("Indexing demo");
    expect(indexed.stdout).toMatch(/indexed=2/);

    // 2. Search for content present in the fixture. Lexical branch matches
    //    the standalone token "authentication" in the docstring + throw.
    const searched = runCli(["search", "authentication", "--path", ctx.project]);
    expect(searched.status).toBe(0);
    expect(searched.stdout).toContain("scope: project(demo)");
    expect(searched.stdout).toContain("src/auth.ts");

    // 3. Doctor reports no errors. Exits 0 even with warnings.
    const doc = runCli(["doctor"]);
    expect(doc.status).toBe(0);
    // At least the embedding + config + paths checks should be healthy.
    expect(doc.stdout).toMatch(/\[ ok \]\s+config/);
    expect(doc.stdout).toMatch(/\[ ok \]\s+embedding/);
    expect(doc.stdout).toMatch(/\[ ok \]\s+retrieval/);
    // FTS5 probe surfaces with a non-zero row count after the index above.
    expect(doc.stdout).toMatch(/\[ ok \]\s+fts5\s+chunks_fts queryable, \d+ rows indexed/);
  });

  it("find-usages locates the definition site of an exported symbol", () => {
    // index produces the symbol_refs table the find-usages reader consumes.
    expect(runCli(["index", ctx.project]).status).toBe(0);

    // No daemon in the test harness → falls back to a local one-shot
    // runtime (no embedding model needed; symbol_refs is a pure SQLite
    // read). The fixture's auth.ts defines `authenticate`.
    const r = runCli(["find-usages", "authenticate", "--path", ctx.project]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("project: demo");
    expect(r.stdout).toContain("def");
    expect(r.stdout).toContain("src/auth.ts");
  });

  it("find-usages --path and --all are mutually exclusive", () => {
    const r = runCli(["find-usages", "authenticate", "--path", ctx.project, "--all"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("mutually exclusive");
  });

  it("model use writes config; doctor reflects the new model", () => {
    // --yes skips the interactive confirm (#315 / cli sibling). Without
    // a TTY in the test harness, the confirm would refuse and exit 1.
    const used = runCli(["model", "use", "Xenova/bge-small-en-v1.5", "--yes"]);
    expect(used.status).toBe(0);
    expect(used.stderr).toContain("switched embedding.model to Xenova/bge-small-en-v1.5");

    const cur = runCli(["model", "current"]);
    expect(cur.status).toBe(0);
    expect(cur.stdout.trim()).toBe("Xenova/bge-small-en-v1.5");

    const doc = runCli(["doctor"]);
    expect(doc.stdout).toContain("Xenova/bge-small-en-v1.5");
  });

  it("purge --force clears the index after a re-index", () => {
    expect(runCli(["index", ctx.project]).status).toBe(0);

    const purged = runCli(["purge", ctx.project, "--force"]);
    expect(purged.status).toBe(0);
    expect(purged.stderr).toContain("cleared");

    // Search now returns nothing for that project.
    const searched = runCli(["search", "authentication", "--path", ctx.project]);
    expect(searched.stdout).toContain("results: 0");
  });

  it("reset index --force without --force is rejected", () => {
    const noForce = runCli(["reset", "index"]);
    expect(noForce.status).not.toBe(0);
    expect(noForce.stderr).toContain("refusing without --force");
  });

  it("first-run: config init writes template, config show reads it back", () => {
    const init = runCli(["config", "init"]);
    expect(init.status).toBe(0);
    expect(init.stderr).toContain("wrote");

    const show = runCli(["config", "show"]);
    expect(show.status).toBe(0);
    expect(show.stdout).toContain("loctx config (effective)");
    // The template sets workspace_roots to ~/Workspaces; the env-isolated
    // cfg dir resolves the leaf source as 'global', not 'default'.
    expect(show.stdout).toMatch(/workspace_roots:/);
  });

  it("add -y from inside a project walks up to the root and activates", () => {
    // Run from a nested directory; the walk-up logic must find the
    // .git marker at ctx.project and activate that project.
    const nested = join(ctx.project, "src");
    const added = runCli(["add", "-y"], {}, nested);
    expect(added.status).toBe(0);
    expect(added.stderr).toContain("resolved project: demo");
    expect(added.stderr).toContain("[loctx activate] demo");
    expect(added.stderr).toMatch(/indexed=\d+/);
  });

  it("add fails clearly when no project marker is anywhere on the chain", () => {
    // Run from a directory outside any project (the workspace tmp root
    // has no marker — only its `demo/` child does).
    const orphan = runCli(["add", "-y"], {}, ctx.workspace);
    expect(orphan.status).not.toBe(0);
    expect(orphan.stderr).toContain("no project marker found");
  });

  it("purge . resolves cwd's project (no path required)", () => {
    expect(runCli(["index", ctx.project]).status).toBe(0);

    const nested = join(ctx.project, "src");
    const purged = runCli(["purge", ".", "--force"], {}, nested);
    expect(purged.status).toBe(0);
    expect(purged.stderr).toContain("cleared demo");
  });

  it("model-swap warns about reindex requirement (#99)", () => {
    // The 'model use' command writes the new model to config and emits
    // a warning telling the user the next start will trip
    // CollectionIdentityMismatch unless they reset + reindex. The
    // warning copy is the contract this regression test pins.
    const swap = runCli(["model", "use", "Xenova/bge-small-en-v1.5", "--yes"]);
    expect(swap.status).toBe(0);
    const all = `${swap.stderr}${swap.stdout}`;
    expect(all).toMatch(/reset.*index|CollectionIdentityMismatch|reindex/i);
  });
});

/** `loctx lifecycle --json`, parsed. */
function lifecycleJson(): {
  policy: { mode: string };
  projects: Array<{ name: string; state: string; pinned: boolean; op: string | null }>;
} {
  const r = runCli(["lifecycle", "--json"]);
  expect(r.status).toBe(0);
  return JSON.parse(r.stdout);
}

/** workspace_roots on the tmp workspace, so discovery sees `demo` (and nothing of the host's). */
function writeRootsConfig(extra = ""): void {
  writeFileSync(
    join(ctx.cfg, "config.yaml"),
    `workspace_roots:\n  - ${realpathSync(ctx.workspace)}\n${extra}`,
    "utf-8",
  );
}

describe("loctx CLI: lifecycle verbs without a daemon (#596)", () => {
  beforeEach(() => writeRootsConfig());

  it("sleep then wake flip the state; pin and unpin flip the pin; archive needs a daemon", () => {
    expect(runCli(["index", ctx.project]).status).toBe(0);

    const slept = runCli(["sleep", ctx.project]);
    expect(slept.status).toBe(0);
    expect(slept.stderr).toContain("demo: awake → sleeping (no daemon; state only)");
    expect(slept.stderr).toContain("`loctx wake");
    expect(lifecycleJson().projects).toEqual([
      expect.objectContaining({ name: "demo", state: "sleeping", pinned: false }),
    ]);
    // Sleeping twice is a conflict.
    expect(runCli(["sleep", ctx.project]).status).toBe(2);

    // No daemon: the search notice must not promise a wake.
    const searched = runCli(["search", "authentication", "--path", ctx.project]);
    expect(searched.status).toBe(0);
    expect(searched.stderr).toMatch(
      /# lifecycle: demo is asleep; results come from the index as of \d{4}-\d{2}-\d{2}\. It is refreshed when the daemon runs, or with `loctx wake \/.*demo`\./,
    );
    expect(searched.stderr).not.toContain("waking it now");
    expect(lifecycleJson().projects[0]?.state).toBe("sleeping");

    const woke = runCli(["wake", ctx.project]);
    expect(woke.status).toBe(0);
    expect(woke.stderr).toContain("demo: sleeping → awake (no daemon; state only)");
    expect(lifecycleJson().projects[0]?.state).toBe("awake");

    expect(runCli(["pin", ctx.project]).status).toBe(0);
    expect(lifecycleJson().projects[0]?.pinned).toBe(true);
    const unpinned = runCli(["unpin", ctx.project]);
    expect(unpinned.status).toBe(0);
    expect(unpinned.stderr).toContain("demo: unpinned");
    expect(lifecycleJson().projects[0]?.pinned).toBe(false);

    // --timeout takes a positive number of seconds.
    for (const bad of ["0", "-5", "soon"]) {
      const r = runCli(["archive", ctx.project, "--timeout", bad]);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("expected a positive number of seconds");
    }

    for (const verb of ["archive", "restore"]) {
      const r = runCli([verb, ctx.project]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`${verb} needs a running daemon (\`loctx start\`)`);
    }
  });

  it("lifecycle prints the table and the policy line", () => {
    expect(runCli(["index", ctx.project]).status).toBe(0);
    const r = runCli(["lifecycle"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^project\s+state\s+pin\s+idle\s+archive\s+suggestion/);
    expect(r.stdout).toMatch(/demo\s+awake/);
    expect(r.stdout).toContain(
      "policy: suggest · sleep after 7 d · archive after 30 d · budget off",
    );
    expect(lifecycleJson().policy.mode).toBe("suggest");
  });

  it("a project whose folder is gone is listed with a marker and when it will be archived (#616)", () => {
    expect(runCli(["index", ctx.project]).status).toBe(0);
    rmSync(ctx.project, { recursive: true, force: true });

    // Default policy: missing_folder archive after 60 minutes. No daemon
    // tick has stamped the folder yet, so the grace counts from now.
    const r = runCli(["lifecycle"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(
      /demo \(folder missing\)\s+awake\s+\d+ d\s+archive in (59|60) min \(folder-missing\)/,
    );
    expect(r.stdout).toContain("missing folders: archive after 60 min, purge after 30 d");
    expect(lifecycleJson().projects).toEqual([
      expect.objectContaining({
        name: "demo",
        missing: true,
        state: "awake",
        suggestion: null,
        outlook: expect.objectContaining({ verb: "archive", reason: "folder-missing" }),
      }),
    ]);

    // missing_folder: suggest lists it at once.
    writeRootsConfig("lifecycle:\n  missing_folder: suggest\n");
    expect(lifecycleJson().projects[0]).toMatchObject({
      suggestion: { verb: "archive", reason: "folder-missing" },
      outlook: { verb: "archive", reason: "folder-missing", at: null },
    });

    // The gone path still names the recorded project (no marker walk).
    const pinned = runCli(["pin", ctx.project]);
    expect(pinned.status).toBe(0);
    expect(pinned.stderr).toContain("demo: pinned");
    // Pinned: no suggestion, no outlook.
    expect(lifecycleJson().projects[0]).toMatchObject({
      pinned: true,
      suggestion: null,
      outlook: null,
    });
  });
});

describe("loctx CLI: lifecycle verbs against a daemon (#596)", () => {
  let daemon: ChildProcess | null = null;

  afterEach(async () => {
    const child = daemon;
    daemon = null;
    if (child === null || child.exitCode !== null) return;
    await new Promise<void>((resolveExit) => {
      child.once("exit", () => resolveExit());
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 8_000);
    });
  }, 30_000);

  async function startDaemon(extraYaml = "", extraEnv: Record<string, string> = {}): Promise<void> {
    const port = 34000 + Math.floor(Math.random() * 1000);
    writeRootsConfig(`daemon:\n  port: ${port}\n  hostname: localhost\n${extraYaml}`);
    daemon = spawn(process.execPath, [CLI_PATH, "start", "--no-watch"], {
      cwd: ctx.workspace,
      env: {
        ...process.env,
        LOCTX_DATA_DIR: ctx.data,
        LOCTX_CONFIG_DIR: ctx.cfg,
        LOCTX_EMBEDDING_PROVIDER: "fake",
        ...extraEnv,
      },
      stdio: "ignore",
    });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`http://localhost:${port}/api/status`)).ok) return;
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error("daemon did not come up");
  }

  it("archive then restore print both transitions; a second archive exits 2; --no-wait returns on accept", async () => {
    expect(runCli(["index", ctx.project]).status).toBe(0);
    await startDaemon();

    const archived = runCli(["archive", ctx.project, "--timeout", "600"]);
    expect(archived.status).toBe(0);
    expect(archived.stderr).toMatch(
      /\[loctx archive\] demo: awake → archived, \d+(\.\d+)? (B|KB|MB) archive \(\d+\.\ds\)\./,
    );
    // Says what happened and how to undo it.
    expect(archived.stderr).toContain("undo with `loctx restore");

    const again = runCli(["archive", ctx.project]);
    expect(again.status).toBe(2);
    expect(again.stderr).toContain("already archived (wrong_state)");

    const restored = runCli(["restore", ctx.project]);
    expect(restored.status).toBe(0);
    expect(restored.stderr).toMatch(
      /\[loctx restore\] demo: archived → awake, 0 files re-embedded \(\d+\.\ds\)/,
    );

    const noWait = runCli(["archive", ctx.project, "--no-wait"]);
    expect(noWait.status).toBe(0);
    expect(noWait.stderr).toContain("demo: archive accepted; the daemon runs it in the background");
    expect(noWait.stderr).not.toContain("→");
    // It still completes in the daemon.
    const deadline = Date.now() + 15_000;
    while (lifecycleJson().projects[0]?.state !== "archived" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(lifecycleJson().projects[0]).toMatchObject({ state: "archived", op: null });

    // wake of an archived project restores it and waits.
    const woke = runCli(["wake", ctx.project]);
    expect(woke.status).toBe(0);
    expect(woke.stderr).toContain("demo is archived; restoring it.");
    expect(woke.stderr).toContain("demo: archived → awake, 0 files re-embedded");

    const slept = runCli(["sleep", ctx.project]);
    expect(slept.status).toBe(0);
    expect(slept.stderr).toMatch(/demo: awake → sleeping \(\d+\.\ds\)\./);
    const json = lifecycleJson();
    expect(json.policy.mode).toBe("suggest");
    expect(json.projects[0]).toMatchObject({ name: "demo", state: "sleeping" });

    // A scoped search prints the notice, and the daemon wakes the project.
    const searched = runCli(["search", "authentication", "--path", ctx.project]);
    expect(searched.status).toBe(0);
    expect(searched.stderr).toContain("# lifecycle: demo is asleep; waking it now.");
    const awakeBy = Date.now() + 15_000;
    while (lifecycleJson().projects[0]?.state !== "awake" && Date.now() < awakeBy) {
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(lifecycleJson().projects[0]?.state).toBe("awake");
  }, 90_000);

  it("archive and restore a project whose folder is gone; restore skips the reconcile (#616)", async () => {
    expect(runCli(["index", ctx.project]).status).toBe(0);
    const before = runCli(["search", "authentication", "--path", ctx.project]);
    expect(before.stdout).toContain("src/auth.ts");
    rmSync(ctx.project, { recursive: true, force: true });
    await startDaemon();

    expect(lifecycleJson().projects).toEqual([
      expect.objectContaining({
        name: "demo",
        missing: true,
        outlook: expect.objectContaining({ verb: "archive", reason: "folder-missing" }),
      }),
    ]);
    const archived = runCli(["archive", ctx.project, "--timeout", "600"]);
    expect(archived.status).toBe(0);
    expect(archived.stderr).toMatch(/\[loctx archive\] demo: awake → archived/);

    const restored = runCli(["restore", ctx.project, "--timeout", "600"]);
    expect(restored.status).toBe(0);
    expect(restored.stderr).toMatch(/\[loctx restore\] demo: archived → awake \(\d+\.\ds\)\./);
    expect(restored.stderr).toContain(
      "[loctx restore] warning: folder missing: watcher, reconcile and analyzer backfill skipped",
    );
    const after = runCli(["search", "authentication", "--path", ctx.project]);
    expect(after.status).toBe(0);
    expect(after.stdout).toContain("src/auth.ts");
  }, 90_000);

  /** A second indexed project next to `demo`. */
  function second(name: string): string {
    const root = join(ctx.workspace, name);
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, "notes.md"), `# ${name}\n\nWharf ledger for ${name}.\n`, "utf-8");
    expect(runCli(["index", root]).status).toBe(0);
    return root;
  }

  it("archive --missing then purge --missing: one request each, a summary line, pinned skipped (#616)", async () => {
    expect(runCli(["index", ctx.project]).status).toBe(0);
    const other = second("other");
    const keep = second("keep");
    expect(runCli(["pin", keep]).status).toBe(0);
    for (const root of [ctx.project, other, keep]) rmSync(root, { recursive: true, force: true });
    await startDaemon();

    const archived = runCli(["archive", "--missing", "--timeout", "600"]);
    expect(archived.status).toBe(0);
    expect(archived.stderr).toMatch(
      /\[loctx archive\] archived 2 of 2 project\(s\) whose folder is missing: .+ of index into .+ of archives \(\d+\.\ds\); skipped pinned: keep\./,
    );
    const states = Object.fromEntries(lifecycleJson().projects.map((p) => [p.name, p.state]));
    expect(states).toEqual({ demo: "archived", other: "archived", keep: "awake" });

    expect(runCli(["purge", "--missing"]).status).not.toBe(0); // needs --force
    const purged = runCli(["purge", "--missing", "--force", "--timeout", "600"]);
    expect(purged.status).toBe(0);
    expect(purged.stderr).toMatch(
      /\[loctx purge\] purged 2 of 2 project\(s\) whose folder is missing: .+ freed \(\d+\.\ds\); skipped pinned: keep\./,
    );
    expect(lifecycleJson().projects.map((p) => p.name)).toEqual(["keep"]);
  }, 90_000);

  it("missing_folder archive with grace 0 archives on the boot tick, no manual call (#616)", async () => {
    expect(runCli(["index", ctx.project]).status).toBe(0);
    rmSync(ctx.project, { recursive: true, force: true });
    await startDaemon("lifecycle:\n  missing_grace_minutes: 0\n", {
      LOCTX_LIFECYCLE_TICK_MS: "500",
    });
    const deadline = Date.now() + 20_000;
    while (lifecycleJson().projects[0]?.state !== "archived" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(lifecycleJson().projects[0]).toMatchObject({
      name: "demo",
      state: "archived",
      op: null,
      outlook: expect.objectContaining({ verb: "purge", reason: "missing-retention" }),
    });
  }, 90_000);
});

describe.skipIf(process.env["LOCTX_E2E_NETWORK"] !== "1")(
  "loctx CLI: real-network smoke (LOCTX_E2E_NETWORK=1)",
  () => {
    it("model download → index → search returns a real result", () => {
      // No fake-provider override here; the network gate must let
      // model-download through and the real ONNX pipeline must produce
      // embeddings.
      const dl = runCli(["model", "download", "Xenova/all-MiniLM-L6-v2"], {
        LOCTX_EMBEDDING_PROVIDER: "",
      });
      expect(dl.status).toBe(0);
      expect(dl.stderr).toContain("done");

      const indexed = runCli(["index", ctx.project], { LOCTX_EMBEDDING_PROVIDER: "" });
      expect(indexed.status).toBe(0);
      expect(indexed.stdout).toMatch(/indexed=2/);

      const searched = runCli(["search", "rate limit middleware", "--path", ctx.project], {
        LOCTX_EMBEDDING_PROVIDER: "",
      });
      expect(searched.status).toBe(0);
      expect(searched.stdout).toContain("src/rate-limit.ts");
    }, 120_000);
  },
);
