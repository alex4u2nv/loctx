/**
 * Wake against a real runtime (#593): fake embeddings, real StateStore,
 * LanceDB and reconciler, no watchers. Edits made while a project slept
 * are indexed by the wake's stat-trusting reconcile.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildRuntime, type Runtime } from "../../src/container.js";
import { ProjectLifecycle } from "../../src/lifecycle/service.js";
import { NO_WATCHERS } from "../../src/lifecycle/types.js";
import { type Project, projectId } from "../../src/models.js";
import { makeTestConfig } from "../helpers/config.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

let tmp: string;
let runtime: Runtime;
let project: Project;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  tmp = mkTmpDir("loctx-wake-int-");
  for (const key of ["LOCTX_DATA_DIR", "LOCTX_CONFIG_DIR"]) saved[key] = process.env[key];
  process.env["LOCTX_DATA_DIR"] = join(tmp, "data");
  process.env["LOCTX_CONFIG_DIR"] = join(tmp, "cfg");
  const root = join(tmp, "ws", "demo");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(root, "src", "alpha.ts"), "export const alpha = 1;\n");
  writeFileSync(join(root, "src", "beta.ts"), "export const beta = 2;\n");
  project = Object.freeze({ id: projectId("demo-1"), name: "demo", root });
  runtime = await buildRuntime(makeTestConfig(join(tmp, "ws"), join(tmp, "data")));
});

afterEach(async () => {
  await runtime.close();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmTmpDir(tmp);
});

describe("ProjectLifecycle wake on a real runtime (#593)", () => {
  it("indexes edits made while asleep: both searchable, reindexed === 2", async () => {
    await runtime.indexer.indexProject(project);
    const lifecycle = new ProjectLifecycle({
      state: runtime.state,
      vectors: runtime.vectors,
      reconciler: runtime.reconciler,
      identity: runtime.embeddings.identity,
      paths: runtime.config.paths,
      watchers: NO_WATCHERS,
      backfillAnalyzers: runtime.backfillAnalyzers,
    });

    await lifecycle.sleep(project.id, { reason: "user" });
    expect(runtime.state.getProjectRecord(project.id)?.lifecycle).toBe("sleeping");

    // A different size, so the stat fast path cannot mistake it for unchanged.
    writeFileSync(
      join(project.root, "src", "alpha.ts"),
      "export const zebraquokka = 'edited while asleep';\n",
    );
    writeFileSync(
      join(project.root, "src", "gamma.ts"),
      "export function narwhalpangolin() { return 3; }\n",
    );

    const result = await lifecycle.wake(project.id, { reason: "use" });
    expect(result).toMatchObject({ from: "sleeping", to: "awake", reindexed: 2, warnings: [] });
    expect(runtime.state.getProjectRecord(project.id)?.lifecycle).toBe("awake");

    for (const [query, file] of [
      ["zebraquokka", "src/alpha.ts"],
      ["narwhalpangolin", "src/gamma.ts"],
    ] as const) {
      const r = await runtime.searcher.search({ query, path: project.root });
      expect(r.results.map((x) => x.relPath)).toContain(file);
      // Awake again: no stale notice.
      expect(r.lifecycle).toEqual([]);
    }
  });
});
