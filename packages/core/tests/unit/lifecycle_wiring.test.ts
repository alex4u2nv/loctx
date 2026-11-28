/**
 * Runtime-level activity wiring (#592 R9-R11). A real runtime (fake
 * embeddings) over a real project: the background passes that rewrite
 * `last_indexed_at` must leave `last_activity_at` alone, and only a
 * scoped search may stamp it. A new row starts with NULL, so any stray
 * touch shows up as a non-null value.
 */

import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildRuntime, type Runtime, scoreProjectHealth } from "../../src/container.js";
import { makeProject } from "../../src/discovery.js";
import type { Project } from "../../src/models.js";
import { makeTestConfig } from "../helpers/config.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

let tmp: string;
let runtime: Runtime;
let project: Project;
let savedData: string | undefined;
let savedCfg: string | undefined;

beforeEach(async () => {
  tmp = realpathSync(mkTmpDir("loctx-activity-wiring-"));
  savedData = process.env["LOCTX_DATA_DIR"];
  savedCfg = process.env["LOCTX_CONFIG_DIR"];
  process.env["LOCTX_DATA_DIR"] = join(tmp, "data");
  process.env["LOCTX_CONFIG_DIR"] = join(tmp, "cfg");

  const workspace = join(tmp, "ws");
  const root = join(workspace, "demo");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(root, "src", "app.ts"), "export function hello() {\n  return 1;\n}\n");

  // Background queue + the in-process quality analyzer on, so the
  // backfill and health passes below do real work (no external binaries).
  const base = makeTestConfig(workspace, join(tmp, "data"));
  runtime = await buildRuntime(
    makeTestConfig(workspace, join(tmp, "data"), {
      analyzers: {
        ...base.analyzers,
        backgroundEnabled: true,
        quality: { ...base.analyzers.quality, enabled: true },
        // The shared test config omits this section (nothing there turns
        // the queue on); the analyzer table reads it once the queue runs.
        definitions: {
          enabled: false,
          okfDefault: false,
          globs: [],
          schemas: [],
          requireFrontmatter: false,
          checkLinks: false,
          maxFindingsPerFile: 50,
        },
      },
    }),
  );
  project = makeProject(root);
  runtime.state.upsertProjectWithActive(project, true);
  await runtime.indexer.indexProject(project);
  await runtime.enrichments.drainAll();
});

afterEach(async () => {
  await runtime.close();
  if (savedData === undefined) delete process.env["LOCTX_DATA_DIR"];
  else process.env["LOCTX_DATA_DIR"] = savedData;
  if (savedCfg === undefined) delete process.env["LOCTX_CONFIG_DIR"];
  else process.env["LOCTX_CONFIG_DIR"] = savedCfg;
  rmTmpDir(tmp);
});

function lastActivity(): string | null {
  return runtime.state.getProjectRecord(project.id)?.lastActivityAt ?? null;
}

describe("activity wiring on a real runtime (#592)", () => {
  it("indexing does not touch (the setup's initial pass)", () => {
    expect(runtime.state.getProjectRecord(project.id)?.lastIndexedAt).not.toBeNull();
    expect(lastActivity()).toBeNull();
  });

  it("a reconcile pass does not touch", async () => {
    await runtime.reconciler.reconcileAll([project]);
    expect(runtime.state.getProjectRecord(project.id)?.lastReconciledAt).not.toBeNull();
    expect(lastActivity()).toBeNull();
  });

  it("an analyzer backfill does not touch", async () => {
    // Drop the quality row so the backfill has a file to re-analyze.
    const file = runtime.state.getFile(project.id, "src/app.ts");
    if (file === null) throw new Error("src/app.ts was not indexed");
    runtime.state.deleteFileEnrichment(file.fileId, "quality");
    const { enqueued } = await runtime.backfillAnalyzers();
    expect(enqueued).toBeGreaterThan(0);
    await runtime.enrichments.drainAll();
    expect(lastActivity()).toBeNull();
  });

  it("health scoring does not touch", async () => {
    expect(await scoreProjectHealth(runtime, project)).not.toBeNull();
    expect(lastActivity()).toBeNull();
  });

  it("a workspace-wide search does not touch; a mode-all path does not either", async () => {
    await runtime.searcher.search({ query: "hello" });
    const outside = await runtime.searcher.search({ query: "hello", path: join(tmp, "data") });
    expect(outside.resolvedScope.mode).toBe("all");
    expect(lastActivity()).toBeNull();
  });

  it("a scoped search stamps last_activity_at through runtime.activity", async () => {
    const sources: string[] = [];
    runtime.activity.onTouch((id, source) => {
      if (id === project.id) sources.push(source);
    });
    const before = new Date().toISOString();
    await runtime.searcher.search({ query: "hello", path: join(project.root, "src") });
    expect(sources).toEqual(["search"]);
    expect((lastActivity() ?? "") >= before).toBe(true);
  });

  it("a failing touchProject write (SQLITE_BUSY) does not fail the search (R12)", async () => {
    const busy = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    runtime.state.touchProject = () => {
      throw busy;
    };
    const response = await runtime.searcher.search({ query: "hello", path: project.root });
    expect(response.resolvedScope.mode).toBe("project");
    expect(lastActivity()).toBeNull();
  });
});
