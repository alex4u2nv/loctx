/**
 * runDoctorChecks + worstStatus (#470). Drives the diagnostics against a
 * hermetic tmp-path config and asserts the status each check produces.
 */

import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { type DoctorCheck, runDoctorChecks, worstStatus } from "../../src/doctor.js";
import { projectId, fileId as toFileId } from "../../src/models.js";
import { StateStore } from "../../src/storage/state.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

let tmp: string;
let savedData: string | undefined;
let savedCfg: string | undefined;

beforeEach(() => {
  tmp = mkTmpDir();
  savedData = process.env["LOCTX_DATA_DIR"];
  savedCfg = process.env["LOCTX_CONFIG_DIR"];
  process.env["LOCTX_DATA_DIR"] = join(tmp, "data");
  process.env["LOCTX_CONFIG_DIR"] = join(tmp, "cfg");
});
afterEach(() => {
  if (savedData === undefined) delete process.env["LOCTX_DATA_DIR"];
  else process.env["LOCTX_DATA_DIR"] = savedData;
  if (savedCfg === undefined) delete process.env["LOCTX_CONFIG_DIR"];
  else process.env["LOCTX_CONFIG_DIR"] = savedCfg;
  rmTmpDir(tmp);
});

function byName(checks: ReadonlyArray<DoctorCheck>, name: string): DoctorCheck | undefined {
  return checks.find((c) => c.name === name);
}

describe("runDoctorChecks (#470)", () => {
  it("reports config ok, daemon not-running as a warning, and absent state DB as a warning", async () => {
    const config = loadConfig();
    const checks = await runDoctorChecks(config);

    expect(byName(checks, "config")?.status).toBe("ok");
    expect(byName(checks, "daemon")?.status).toBe("warn");
    expect(byName(checks, "daemon")?.detail).toMatch(/not running/);
    expect(byName(checks, "state.sqlite3")?.status).toBe("warn");
  });

  it("marks an existing dir ok and a missing dir as a warning", async () => {
    const config = loadConfig(); // ensurePaths created every storage dir
    // Remove one so the "will be created on first use" branch fires.
    rmSync(config.paths.vectorDir, { recursive: true, force: true });
    const checks = await runDoctorChecks(config);
    expect(byName(checks, "path:dataDir")?.status).toBe("ok");
    expect(byName(checks, "path:vectorDir")?.status).toBe("warn");
    expect(byName(checks, "path:vectorDir")?.detail).toMatch(/will be created/);
  });

  it("errors when a path that should be a directory is a file", async () => {
    const config = loadConfig();
    // Replace the logs dir with a regular file.
    rmSync(config.paths.logsDir, { recursive: true, force: true });
    writeFileSync(config.paths.logsDir, "not a dir");
    const checks = await runDoctorChecks(config);
    expect(byName(checks, "path:logsDir")?.status).toBe("error");
    expect(byName(checks, "path:logsDir")?.detail).toMatch(/not a directory/);
  });
});

describe("doctor fts5 probe: integrity check (#610 R5)", () => {
  /** A state DB with one indexed chunk at the configured path. */
  function seedState(path: string): void {
    const store = new StateStore(path);
    const pid = projectId("p1");
    const fid = toFileId("p1:a.ts");
    store.upsertProject({ id: pid, name: "p1", root: join(tmp, "p1") });
    store.upsertFile({
      fileId: fid,
      projectId: pid,
      relPath: "a.ts",
      size: 1,
      mtime: 1,
      contentSha: "sha",
      indexedAt: "2026-01-01T00:00:00.000Z",
      embeddingIdentity: "fake|hash|d=16|n=1",
      error: null,
    });
    store.replaceChunks(fid, [
      {
        chunkId: "c1",
        fileId: fid,
        projectId: pid,
        relPath: "a.ts",
        startLine: 1,
        endLine: 2,
        kind: "function",
        symbols: ["parseRun"],
        document: "parse the token stream",
      },
    ]);
    store.close();
  }

  it("is ok on a consistent index", async () => {
    const config = loadConfig();
    seedState(config.paths.stateDb);
    const fts = byName(await runDoctorChecks(config), "fts5");
    expect(fts?.status).toBe("ok");
    expect(fts?.detail).toMatch(/1 rows indexed/);
  });

  it("errors with the rebuild fix when an FTS 'delete' was issued with the wrong text", async () => {
    const config = loadConfig();
    seedState(config.paths.stateDb);
    const raw = new Database(config.paths.stateDb);
    const { id } = raw.prepare("SELECT id FROM chunk_text").get() as { id: number };
    raw
      .prepare(
        "INSERT INTO chunks_fts(chunks_fts, rowid, document, symbols) VALUES('delete', ?, 'wrong text', 'parseRun')",
      )
      .run(id);
    raw.close();

    const fts = byName(await runDoctorChecks(config), "fts5");
    expect(fts?.status).toBe("error");
    expect(fts?.detail).toMatch(/integrity check failed/);
    expect(fts?.detail).toContain(
      `sqlite3 "${config.paths.stateDb}" "INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')"`,
    );
    expect(fts?.detail).toMatch(/loctx reset index --force/);

    // The documented fix works: after 'rebuild' the probe is ok again.
    const fix = new Database(config.paths.stateDb);
    fix.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')");
    fix.close();
    expect(byName(await runDoctorChecks(config), "fts5")?.status).toBe("ok");
  });
});

describe("worstStatus", () => {
  const mk = (status: DoctorCheck["status"]): DoctorCheck => ({ name: "x", status, detail: "" });

  it("returns ok when every check is ok", () => {
    expect(worstStatus([mk("ok"), mk("ok")])).toBe("ok");
  });

  it("escalates to warn on any warning", () => {
    expect(worstStatus([mk("ok"), mk("warn"), mk("ok")])).toBe("warn");
  });

  it("escalates to error when any check errors, regardless of order", () => {
    expect(worstStatus([mk("warn"), mk("error"), mk("ok")])).toBe("error");
    expect(worstStatus([mk("error")])).toBe("error");
  });

  it("returns ok for an empty check list", () => {
    expect(worstStatus([])).toBe("ok");
  });
});
