/**
 * GET /api/status reports whether the embedding model's session is
 * loaded (#588): the provider idle-unloads, so "runtime built" and
 * "model loaded" are different facts.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config, EmbeddingProvider, Runtime } from "@loctx/core";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mountStatus } from "../../../server/api/status.js";
import type { StatusPayload } from "../../../shared/contracts.js";
import { appWith, fakeConfig, fakeRuntime } from "../helpers/harness.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loctx-status-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function statusConfig(): Config {
  return fakeConfig({
    paths: {
      dataDir: dir,
      configDir: join(dir, "cfg"),
      stateDb: join(dir, "state.sqlite3"),
      vectorDir: join(dir, "vectors"),
      logsDir: join(dir, "logs"),
      archiveDir: join(dir, "archives"),
    },
    embedding: { provider: "huggingface-transformers", model: "m", normalize: true },
    retrieval: { mode: "hybrid", rrfK: 60 },
    watcher: { debounceMs: 0 },
    reconciliation: { runOnStart: false, intervalSeconds: 0, verifyIntervalHours: 24 },
    maintenance: { compactIntervalHours: 0 },
  } as unknown as Partial<Config>);
}

function runtimeWith(embeddings: Partial<EmbeddingProvider>): Runtime {
  return {
    ...fakeRuntime({ state: { readUsageStats: () => [] } }),
    embeddings,
    enrichments: {
      status: () => ({ depth: 0, running: 0, completed: 0, failures: 0, lastRunAt: null }),
    },
    maintenanceStatus: () => ({
      running: false,
      startedAt: null,
      lastRunAt: null,
      lastFreedBytes: null,
    }),
  } as unknown as Runtime;
}

async function status(runtime: Runtime): Promise<StatusPayload["runtime"]> {
  const app = appWith(mountStatus, statusConfig(), runtime);
  const res = await app.request("/api/status");
  expect(res.status).toBe(200);
  return ((await res.json()) as StatusPayload).runtime;
}

describe("GET /api/status embeddingLoaded", () => {
  it("reflects runtime.embeddings.isLoaded()", async () => {
    let loaded = false;
    const runtime = runtimeWith({ isLoaded: () => loaded });
    expect(await status(runtime)).toMatchObject({ embeddingReady: true, embeddingLoaded: false });
    loaded = true;
    expect(await status(runtime)).toMatchObject({ embeddingReady: true, embeddingLoaded: true });
  });

  it("is true when the provider has no isLoaded (in-process providers)", async () => {
    expect(await status(runtimeWith({}))).toMatchObject({ embeddingLoaded: true });
  });

  it("is false while the runtime has not been built", async () => {
    const app = new Hono();
    mountStatus(app, statusConfig(), async () => {
      throw new Error("still booting");
    });
    const body = (await (await app.request("/api/status")).json()) as StatusPayload;
    expect(body.runtime).toMatchObject({ embeddingReady: false, embeddingLoaded: false });
  });
});

describe("GET /api/status lifecycle (#596)", () => {
  it("is null without a lifecycle service", async () => {
    const app = appWith(mountStatus, statusConfig(), runtimeWith({}));
    const body = (await (await app.request("/api/status")).json()) as StatusPayload;
    expect(body.lifecycle).toBeNull();
  });

  it("carries the policy and the count of suggestions that still apply", async () => {
    const record = (id: string, lifecycle: string) => ({ id, lifecycle, lifecycleOp: null });
    const runtime = {
      ...runtimeWith({}),
      state: {
        readUsageStats: () => [],
        listProjects: () => [record("a", "awake"), record("b", "sleeping"), record("c", "awake")],
      },
    } as unknown as Runtime;
    const plan = {
      computedAt: "2026-11-28T08:00:00.000Z",
      mode: "suggest",
      // a: applies. b: a sleep of a sleeping project no longer does. c: in flight.
      actions: ["a", "b", "c"].map((projectId) => ({ verb: "sleep", projectId })),
      footprintBytes: 99,
      budgetBytes: null,
      projectedBytes: 99,
      overBudget: false,
    };
    const app = new Hono();
    mountStatus(
      app,
      statusConfig(),
      async () => runtime,
      {
        inflight: () => [{ projectId: "c", op: "waking" }],
      } as never,
      { lastPlan: () => plan } as never,
    );
    const body = (await (await app.request("/api/status")).json()) as StatusPayload;
    expect(body.lifecycle).toMatchObject({
      mode: "suggest",
      footprintBytes: 99,
      planComputedAt: plan.computedAt,
      suggestions: 1,
    });
  });
});
