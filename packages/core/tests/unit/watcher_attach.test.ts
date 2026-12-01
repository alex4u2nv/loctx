/**
 * Shared watcher attach / detach (#593). Real `@parcel/watcher`
 * subscriptions over a tmp project, stub indexer whose filter accepts
 * everything except `*.skip` files.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectIndexer } from "../../src/indexing/indexer.js";
import { type Project, type ProjectId, projectId } from "../../src/models.js";
import {
  attachProjectWatcher,
  detachProjectWatcher,
  registryWatcherPort,
} from "../../src/watcher/attach.js";
import { WatcherRegistry } from "../../src/watcher/registry.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

let tmp: string;
let registry: WatcherRegistry;
let project: Project;

beforeEach(() => {
  tmp = mkTmpDir("loctx-attach-");
  registry = new WatcherRegistry();
  const root = join(tmp, "demo");
  mkdirSync(join(root, "src"), { recursive: true });
  project = { id: projectId("demo-1"), name: "demo", root };
});

afterEach(async () => {
  for (const snap of registry.list()) await registry.get(snap.projectId)?.watcher.stop();
  rmTmpDir(tmp);
});

function stubIndexer(indexed: string[] = []): ProjectIndexer {
  const filter = {
    shouldIndex: (abs: string) => ({
      shouldIndex: !abs.endsWith(".skip"),
      reason: "ok",
      detail: "",
    }),
    rules: { ignoredDirs: new Set<string>() },
  };
  return {
    indexFile: async (_p: Project, absPath: string) => {
      indexed.push(absPath);
      return { kind: "indexed" as const, relPath: absPath, chunks: 1 };
    },
    deleteFile: async () => undefined,
    reevaluateFilter: async () => ({ checked: 0, pruned: 0, prunedRelPaths: [] }),
    filterFactory: () => filter,
  } as unknown as ProjectIndexer;
}

const quiet = { debounceMs: 0, log: () => undefined };

describe("attachProjectWatcher (#593)", () => {
  it("registers an active entry; a second attach is a no-op", async () => {
    const indexer = stubIndexer();
    const first = await attachProjectWatcher(project, indexer, registry, quiet);
    expect(registry.get(project.id)).toMatchObject({ state: "active", watcher: first });
    const second = await attachProjectWatcher(project, indexer, registry, quiet);
    expect(second).toBe(first);
    expect(registry.list()).toHaveLength(1);
  });

  it("concurrent attaches share one start", async () => {
    const indexer = stubIndexer();
    const [a, b] = await Promise.all([
      attachProjectWatcher(project, indexer, registry, quiet),
      attachProjectWatcher(project, indexer, registry, quiet),
    ]);
    expect(a).toBe(b);
    expect(registry.get(project.id)?.watcher).toBe(a);
  });

  it("a start failure registers failed and rethrows; a later attach replaces it", async () => {
    const missing: Project = { ...project, root: join(tmp, "not-yet") };
    await expect(attachProjectWatcher(missing, stubIndexer(), registry, quiet)).rejects.toThrow();
    const failed = registry.get(missing.id);
    expect(failed?.state).toBe("failed");
    expect(failed?.failureReason).not.toBeNull();

    mkdirSync(missing.root, { recursive: true });
    const w = await attachProjectWatcher(missing, stubIndexer(), registry, quiet);
    expect(registry.get(missing.id)).toMatchObject({ state: "active", failureReason: null });
    expect(registry.get(missing.id)?.watcher).toBe(w);
    expect(w).not.toBe(failed?.watcher);
  });

  it("detach stops and unregisters; detaching nothing is a no-op", async () => {
    const w = await attachProjectWatcher(project, stubIndexer(), registry, quiet);
    const stop = vi.spyOn(w, "stop");
    await detachProjectWatcher(project.id, registry);
    expect(stop).toHaveBeenCalledOnce();
    expect(registry.get(project.id)).toBeNull();
    await expect(detachProjectWatcher(project.id, registry)).resolves.toBeUndefined();
  });

  it("onActivity fires on an accepted event only", async () => {
    const touched: ProjectId[] = [];
    const indexed: string[] = [];
    await attachProjectWatcher(project, stubIndexer(indexed), registry, {
      ...quiet,
      onActivity: (id) => touched.push(id),
    });
    // The rejected file goes first: once the accepted one is indexed,
    // the rejected one has had its chance to fire.
    writeFileSync(join(project.root, "src", "ignored.skip"), "x\n");
    writeFileSync(join(project.root, "src", "a.ts"), "export const a = 1;\n");
    await vi.waitFor(() => expect(indexed.some((p) => p.endsWith("a.ts"))).toBe(true), {
      timeout: 5_000,
    });
    // FSEvents may deliver more than one event per write; every accepted
    // dispatch touches once, and the rejected file never dispatches.
    expect(indexed.some((p) => p.endsWith(".skip"))).toBe(false);
    expect(touched.length).toBe(indexed.length);
    expect(new Set(touched)).toEqual(new Set([project.id]));
  });
});

describe("registryWatcherPort (#593)", () => {
  it("attach and detach go through the registry, reading debounce live", async () => {
    let debounce = 0;
    const port = registryWatcherPort(registry, stubIndexer(), {
      debounceMs: () => debounce,
      log: () => undefined,
    });
    debounce = 5;
    await port.attach(project);
    expect(registry.get(project.id)?.state).toBe("active");
    await port.detach(project.id);
    expect(registry.get(project.id)).toBeNull();
  });
});
