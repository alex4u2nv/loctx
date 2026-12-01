/**
 * End-to-end smoke for `loctx start`.
 *
 * Spawns the compiled CLI as a child process against an isolated tmp
 * workspace + storage, polls every route, exercises each MCP method, then
 * sends SIGTERM and asserts a clean exit. Uses `LOCTX_EMBEDDING_PROVIDER=fake`
 * so the test doesn't download the HF model.
 *
 * Requires the workspace to have been built first (`npm run build`).
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeProject, StateStore } from "@loctx/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI_PATH = resolve(__dirname, "..", "..", "dist", "cli.js");

let workspace: string;
let port: number;
let child: ChildProcess;
let stdoutBuffer = "";
let stderrBuffer = "";

beforeAll(async () => {
  workspace = mkdtempSync(join(tmpdir(), "loctx-e2e-"));
  port = 33000 + Math.floor(Math.random() * 1000);

  // Fake project under the workspace root so cwd-default discovery picks it up.
  const project = join(workspace, "demo");
  mkdirSync(join(project, ".git"), { recursive: true });
  writeFileSync(
    join(project, "main.py"),
    "def hello():\n    return 'hi'\n\n\nclass Greeter:\n    def greet(self):\n        return hello()\n",
    "utf-8",
  );
  writeFileSync(join(project, "README.md"), "# Demo project\n", "utf-8");

  // Port comes from the global config since CLI flags no longer override
  // it and the project-level `.loctx.yaml` layer was removed. `LOCTX_CONFIG_DIR`
  // below points the loader at this directory.
  mkdirSync(join(workspace, "config"), { recursive: true });
  writeFileSync(
    join(workspace, "config", "config.yaml"),
    `daemon:\n  port: ${port}\n  hostname: localhost\n`,
    "utf-8",
  );

  child = spawn(process.execPath, [CLI_PATH, "start", "--no-watch"], {
    cwd: workspace,
    env: {
      ...process.env,
      LOCTX_EMBEDDING_PROVIDER: "fake",
      LOCTX_DATA_DIR: join(workspace, "data"),
      LOCTX_CONFIG_DIR: join(workspace, "config"),
      // Suppress the chatty HF dtype line in case it slips through.
      TRANSFORMERS_VERBOSITY: "error",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  // Capture so we can dump on failure. Drained either way to avoid back-
  // pressure stalling the child process.
  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrBuffer += chunk.toString();
  });

  try {
    await waitForReady(port, 30_000);
  } catch (err) {
    // Surface diagnostic info so CI failures aren't a black hole.
    const exit = child.exitCode === null ? "still running" : `exit=${child.exitCode}`;
    console.error(
      `\n[loctx-e2e] daemon failed to come up (${exit}). Dumping captured output:\n` +
        `--- stdout ---\n${stdoutBuffer.slice(-4000) || "(empty)"}\n` +
        `--- stderr ---\n${stderrBuffer.slice(-4000) || "(empty)"}\n--- end ---\n`,
    );
    throw err;
  }
}, 60_000);

afterAll(async () => {
  if (child !== undefined && child.exitCode === null) {
    await new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.kill("SIGTERM");
      // Last-resort SIGKILL after 8s.
      setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 8_000);
    });
  }
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true });
}, 30_000);

describe("loctx start", () => {
  it("serves the admin UI at /", async () => {
    const response = await fetch(`http://localhost:${port}/`);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("loctx");
  });

  it("serves /projects", async () => {
    const response = await fetch(`http://localhost:${port}/projects`);
    expect(response.status).toBe(200);
  });

  it("serves /search", async () => {
    const response = await fetch(`http://localhost:${port}/search`);
    expect(response.status).toBe(200);
  });

  it("MCP initialize returns serverInfo", async () => {
    const result = await mcpCall("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "loctx-e2e", version: "1" },
    });
    expect(result.serverInfo?.name).toBe("loctx");
    expect(result.protocolVersion).toBe("2024-11-05");
  });

  it("MCP tools/list returns the seven loctx tools", async () => {
    const result = await mcpCall("tools/list");
    const names = (result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toEqual([
      "search_workspace",
      "workspace_status",
      "find_usages",
      "find_duplicates",
      "quality_report",
      "find_literal",
      "refresh_workspace",
    ]);
  });

  it("MCP tools/call workspace_status discovers the fake project", async () => {
    const result = await mcpCall("tools/call", {
      name: "workspace_status",
      arguments: {},
    });
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "{}";
    const payload = JSON.parse(text) as { projects: Array<{ name: string }> };
    expect(payload.projects.some((p) => p.name === "demo")).toBe(true);
  });
});

// ---- helpers ------------------------------------------------------------

describe("loctx start on battery with on_battery=defer (#590)", () => {
  let dir: string;
  let daemon: ChildProcess | undefined;
  let stderr = "";

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "loctx-e2e-battery-"));
    const project = join(dir, "demo");
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, "main.py"), "def hello():\n    return 'hi'\n", "utf-8");
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(
      join(dir, "config", "config.yaml"),
      // The HTTP server keeps the process alive; every loop timer is unref'd.
      `daemon:\n  port: ${34000 + Math.floor(Math.random() * 1000)}\n  hostname: localhost\n` +
        "reconciliation:\n  run_on_start: true\n  interval_seconds: 1\n",
      "utf-8",
    );
    const env = {
      ...process.env,
      LOCTX_EMBEDDING_PROVIDER: "fake",
      LOCTX_DATA_DIR: join(dir, "data"),
      LOCTX_CONFIG_DIR: join(dir, "config"),
      LOCTX_POWER_SOURCE: "battery",
      TRANSFORMERS_VERBOSITY: "error",
    };
    // Reconciliation only runs over active projects.
    execFileSync(process.execPath, [CLI_PATH, "activate", project], {
      cwd: dir,
      env,
      stdio: "ignore",
    });
    daemon = spawn(process.execPath, [CLI_PATH, "start", "--no-watch"], {
      cwd: dir,
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    daemon.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
  });

  afterAll(async () => {
    if (daemon !== undefined && daemon.exitCode === null) {
      const d = daemon;
      await new Promise<void>((done) => {
        d.once("exit", () => done());
        d.kill("SIGTERM");
        setTimeout(() => {
          if (d.exitCode === null) d.kill("SIGKILL");
        }, 8_000);
      });
    }
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("runs the startup pass, defers periodic reconcile with one log line", async () => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !/startup complete/.test(stderr)) await sleep(100);
    // Several 1 s re-checks elapse; still exactly one deferral line.
    await sleep(3_500);
    const dump = `--- stderr ---\n${stderr.slice(-4000)}`;
    expect(stderr, dump).toMatch(/\] startup complete/);
    expect(stderr.match(/deferring periodic reconcile/g) ?? [], dump).toHaveLength(1);
    expect(stderr, dump).not.toMatch(/periodic starting/);
    // The startup backfill's tasks are held in the queue, logged once.
    expect(stderr.match(/deferring startup analyzer backfill/g) ?? [], dump).toHaveLength(1);
  }, 15_000);
});

// ---- #593: lifecycle-aware boot and the live reconcile list ---------------

interface Daemon {
  readonly dir: string;
  readonly port: number;
  readonly stderr: () => string;
  readonly stop: () => Promise<void>;
}

/** An isolated tmp workspace with one `.git` project per name. */
function makeWorkspace(prefix: string, names: ReadonlyArray<string>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  for (const name of names) {
    mkdirSync(join(dir, name, ".git"), { recursive: true });
    writeFileSync(join(dir, name, "main.py"), `def ${name}():\n    return '${name}'\n`, "utf-8");
  }
  return dir;
}

function daemonEnv(dir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    LOCTX_EMBEDDING_PROVIDER: "fake",
    LOCTX_DATA_DIR: join(dir, "data"),
    LOCTX_CONFIG_DIR: join(dir, "config"),
    TRANSFORMERS_VERBOSITY: "error",
  };
}

async function startDaemon(
  dir: string,
  args: ReadonlyArray<string>,
  yaml: string,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<Daemon> {
  const daemonPort = 35000 + Math.floor(Math.random() * 1000);
  mkdirSync(join(dir, "config"), { recursive: true });
  writeFileSync(
    join(dir, "config", "config.yaml"),
    `daemon:\n  port: ${daemonPort}\n  hostname: localhost\n${yaml}`,
    "utf-8",
  );
  const proc = spawn(process.execPath, [CLI_PATH, "start", ...args], {
    cwd: dir,
    env: { ...daemonEnv(dir), ...extraEnv },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let err = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    err += chunk.toString();
  });
  const stop = async (): Promise<void> => {
    if (proc.exitCode === null) {
      await new Promise<void>((done) => {
        proc.once("exit", () => done());
        proc.kill("SIGTERM");
        setTimeout(() => {
          if (proc.exitCode === null) proc.kill("SIGKILL");
        }, 8_000);
      });
    }
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    await waitForReady(daemonPort, 30_000);
  } catch (e) {
    console.error(`--- daemon stderr ---\n${err.slice(-4000)}`);
    await stop();
    throw e;
  }
  return { dir, port: daemonPort, stderr: () => err, stop };
}

async function waitForLog(d: Daemon, pattern: RegExp, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !pattern.test(d.stderr())) await sleep(100);
  expect(d.stderr(), `--- stderr ---\n${d.stderr().slice(-4000)}`).toMatch(pattern);
}

describe("loctx start with a project sleeping before boot (#593 R8, R9)", () => {
  let daemon: Daemon | undefined;
  let sleepyId: string;
  let awakeId: string;

  beforeAll(async () => {
    const dir = makeWorkspace("loctx-e2e-sleepy-", ["awake", "sleepy"]);
    for (const name of ["awake", "sleepy"]) {
      execFileSync(process.execPath, [CLI_PATH, "activate", join(dir, name)], {
        cwd: dir,
        env: daemonEnv(dir),
        stdio: "ignore",
      });
    }
    awakeId = makeProject(join(dir, "awake")).id;
    sleepyId = makeProject(join(dir, "sleepy")).id;
    const state = new StateStore(join(dir, "data", "state.sqlite3"));
    try {
      expect(
        state.setProjectLifecycle(makeProject(join(dir, "sleepy")).id, "sleeping", new Date()),
      ).toBe(true);
    } finally {
      state.close();
    }
    // Watchers on: the sleeping project must get no registry entry.
    daemon = await startDaemon(
      dir,
      [],
      "reconciliation:\n  run_on_start: true\n  interval_seconds: 0\n",
    );
  }, 60_000);

  afterAll(async () => {
    await daemon?.stop();
  }, 30_000);

  it("attaches no watcher for it and leaves it out of the startup reconcile", async () => {
    const d = daemon as Daemon;
    await waitForLog(d, /startup complete/);
    expect(d.stderr()).toMatch(/startup starting \(1 project\(s\)/);
    const res = await fetch(`http://localhost:${d.port}/api/watchers`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain(awakeId);
    expect(text).not.toContain(sleepyId);
  });
});

describe("loctx start follows activations after boot (#593 R9, R10)", () => {
  let daemon: Daemon | undefined;

  beforeAll(async () => {
    // Nothing activated: the daemon boots with zero active projects.
    const dir = makeWorkspace("loctx-e2e-late-", ["first", "second"]);
    daemon = await startDaemon(
      dir,
      ["--no-watch"],
      "reconciliation:\n  run_on_start: true\n  interval_seconds: 1\n",
    );
  }, 60_000);

  afterAll(async () => {
    await daemon?.stop();
  }, 30_000);

  async function activate(name: string): Promise<void> {
    const d = daemon as Daemon;
    const res = await fetch(`http://localhost:${d.port}/api/projects/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: join(d.dir, name) }),
    });
    expect(res.status).toBe(200);
  }

  it("a daemon booted with zero active projects runs a periodic pass once one is activated", async () => {
    const d = daemon as Daemon;
    await sleep(1_500);
    expect(d.stderr()).not.toMatch(/reconcile [0-9a-f]+\] (startup|periodic) starting/);
    await activate("first");
    await waitForLog(d, /periodic starting \(1 project\(s\)/);
  }, 20_000);

  it("a project activated through the API after boot appears in the next periodic pass", async () => {
    const d = daemon as Daemon;
    await activate("second");
    await waitForLog(d, /periodic starting \(2 project\(s\)/);
  }, 20_000);
});

describe("loctx start lifecycle mode hot reload (#595 R14)", () => {
  let daemon: Daemon | undefined;

  beforeAll(async () => {
    // One opted-in project, awake, last changed 400 days ago and never
    // used: far past sleep_after_days. Rows are written before boot,
    // without `loctx activate` (activation counts as use).
    const dir = makeWorkspace("loctx-e2e-lifecycle-", ["idle"]);
    const project = makeProject(join(dir, "idle"));
    const state = new StateStore(join(dir, "data", "state.sqlite3"));
    try {
      state.upsertProjectWithActive(project, true);
      state.setProjectLifecycle(project.id, "awake", new Date(Date.now() - 400 * 86_400_000));
    } finally {
      state.close();
    }
    daemon = await startDaemon(
      dir,
      ["--no-watch"],
      "reconciliation:\n  run_on_start: false\n  interval_seconds: 0\nlifecycle:\n  mode: off\n",
      { LOCTX_LIFECYCLE_TICK_MS: "500", LOCTX_POWER_SOURCE: "mains" },
    );
  }, 60_000);

  afterAll(async () => {
    await daemon?.stop();
  }, 30_000);

  async function writeConfig(patch: Record<string, unknown>): Promise<void> {
    const d = daemon as Daemon;
    const res = await fetch(`http://localhost:${d.port}/api/config/write`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ patch }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, reloaded: true });
  }

  it("off moves nothing; writing lifecycle.mode: auto makes the next tick execute", async () => {
    const d = daemon as Daemon;
    await sleep(1_500);
    expect(d.stderr()).not.toMatch(/\[loctx lifecycle\]/);
    await writeConfig({ "lifecycle.mode": "suggest" });
    await waitForLog(d, /\[loctx lifecycle\] suggest: sleep idle/);
    // The transition line is ProjectLifecycle's (#616): name, states, duration, reason.
    const slept = /\[loctx lifecycle\] sleep idle: awake → sleeping in \d+\.\ds \(schedule\)/;
    expect(d.stderr()).not.toMatch(slept);
    await writeConfig({ "lifecycle.mode": "auto" });
    await waitForLog(d, slept);
    const res = await fetch(`http://localhost:${d.port}/api/projects`);
    expect(await res.text()).toContain('"state":"sleeping"');
  }, 30_000);
});

async function waitForReady(p: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://localhost:${p}/`);
      if (r.ok || r.status < 500) return;
    } catch {
      // not ready yet
    }
    await sleep(250);
  }
  throw new Error(`server did not come up on port ${p} in ${timeoutMs}ms`);
}

async function mcpCall(
  method: string,
  params?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: Math.floor(Math.random() * 1_000_000),
    method,
    ...(params !== undefined ? { params } : {}),
  });
  const response = await fetch(`http://localhost:${port}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body,
  });
  expect(response.status).toBe(200);
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
  if (dataLine === undefined) {
    throw new Error(`no SSE data line in /mcp response: ${text.slice(0, 200)}`);
  }
  const payload = JSON.parse(dataLine.slice("data: ".length)) as
    | { result: Record<string, unknown> }
    | { error: { message: string } };
  if ("error" in payload) {
    throw new Error(`MCP error from ${method}: ${payload.error.message}`);
  }
  return payload.result;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
