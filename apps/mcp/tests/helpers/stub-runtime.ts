/**
 * Stub Runtime shared by the registry adapter tests and the daemon-bridge
 * tests (#589): just enough surface for every tool to dispatch without a
 * database, vector store, or model.
 */

import type { Runtime, SearchResponse } from "@loctx/core";

export function stubRuntime(overrides: Partial<Runtime> = {}): Runtime {
  const projectA = { id: "proj-a", name: "alpha", root: "/ws/alpha" };
  const projects = [projectA];
  return {
    config: {
      source: null,
      sources: {},
      workspaceRoots: ["/ws"],
      paths: {
        dataDir: "/data",
        configDir: "/cfg",
        vectorDir: "/data/vectors",
        stateDb: "/data/state.sqlite3",
        logsDir: "/data/logs",
        archiveDir: "/data/archives",
      },
      embedding: { provider: "fake", model: "hash", normalize: true },
      watcher: { debounceMs: 300 },
      daemon: { port: 3000, hostname: "localhost" },
      lifecycle: { mode: "suggest", sleepAfterDays: 7, archiveAfterDays: 30, diskBudgetMb: 0 },
    },
    discovery: {
      discoverProjects: () => projects,
      discoverWithMarkers: () =>
        projects.map((p) => ({ project: p, marker: ".git", markerKind: "git" })),
      resolveProject: () => null,
      configuredRoots: ["/ws"],
    },
    state: {
      listFiles: () => [],
      listProjects: () => [],
      findDuplicateGroups: () => [],
      findLiteralMatches: () => [],
      readUsageStats: () => [],
      getFile: () => null,
      applyUsageDeltas: () => {},
    },
    searcher: {
      search: async () =>
        ({
          resolvedScope: { mode: "all", project: null, relPrefix: null, inputPath: null },
          results: [
            {
              projectId: "proj-a",
              relPath: "src/x.ts",
              startLine: 1,
              endLine: 3,
              score: 0.9,
              snippet: "x",
              language: "typescript",
              kind: "function",
              symbols: [],
            },
          ],
          warnings: [],
        }) satisfies SearchResponse,
    },
    indexer: {
      indexProject: async () => ({
        project: projectA,
        indexed: 0,
        skipped: 0,
        failed: 0,
        elapsedSeconds: 0,
        failures: [],
        total: 0,
      }),
    },
    reconciler: {
      status: () => ({
        running: false,
        startedAt: null,
        currentProjectName: null,
        completed: 0,
        total: 0,
      }),
    },
    rules: {
      ignoredDirs: new Set([".git", "node_modules"]),
      noiseGlobs: ["package-lock.json"],
      secretGlobs: [".env"],
      allowedNamedFiles: new Set(),
    },
    embeddings: {},
    vectors: {},
    activity: { touch: () => undefined, onTouch: () => () => undefined },
    close: () => undefined,
    ...overrides,
  } as unknown as Runtime;
}
