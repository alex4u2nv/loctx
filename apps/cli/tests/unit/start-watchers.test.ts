/**
 * The daemon's boot-time watchers (#592): an event the project filter
 * accepts is use of the project, recorded through `runtime.activity`.
 * Real `@parcel/watcher` stream, stub indexer and tracker.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Config,
  type Project,
  type ProjectIndexer,
  projectId,
  type Runtime,
  WatcherRegistry,
  type WatcherService,
} from "@loctx/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startWatchers } from "../../src/start.js";

let tmp: string;
let watchers: WatcherService[] = [];

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "loctx-start-watch-")));
  mkdirSync(join(tmp, "demo", "src"), { recursive: true });
  mkdirSync(join(tmp, "demo", ".git"), { recursive: true });
  writeFileSync(join(tmp, "demo", ".git", "HEAD"), "ref: refs/heads/main\n");
});

afterEach(async () => {
  for (const w of watchers) await w.stop();
  watchers = [];
  rmSync(tmp, { recursive: true, force: true });
});

/** Only what WatcherService.dispatch calls; the filter accepts every path. */
function stubIndexer(): ProjectIndexer {
  const passThrough = {
    shouldIndex: () => ({ shouldIndex: true, reason: "ok", detail: "" }),
    rules: { ignoredDirs: new Set<string>() },
  };
  return {
    indexFile: async (_p: Project, absPath: string) => ({
      kind: "indexed" as const,
      relPath: absPath,
      chunks: 1,
    }),
    deleteFile: async () => undefined,
    reevaluateFilter: async () => ({ checked: 0, pruned: 0, prunedRelPaths: [] }),
    filterFactory: () => passThrough,
  } as unknown as ProjectIndexer;
}

describe("startWatchers (#592)", () => {
  it("touches the project with source watch on an accepted event", async () => {
    const project: Project = { id: projectId("demo-1"), name: "demo", root: join(tmp, "demo") };
    const touches: string[] = [];
    const activity = {
      touch: (id: string, source: string) => touches.push(`${id}:${source}`),
      onTouch: () => () => undefined,
    } as unknown as Runtime["activity"];

    watchers = await startWatchers(
      { indexer: stubIndexer(), activity },
      [project],
      { watcher: { debounceMs: 0 } } as unknown as Config,
      new WatcherRegistry(),
    );
    expect(watchers).toHaveLength(1);
    expect(touches).toEqual([]);

    writeFileSync(join(project.root, "src", "a.ts"), "export const a = 1;\n");
    await vi.waitFor(() => expect(touches).toContain("demo-1:watch"), { timeout: 5_000 });
  });
});
