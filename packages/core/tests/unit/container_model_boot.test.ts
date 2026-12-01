/**
 * #588 R1/R2/R6: buildRuntime must not import @huggingface/transformers
 * when the embedding identity is known without the model (registry entry
 * or a registered collection), and must keep the boot-time trust gate.
 *
 * Its own file so the module mock and its import flag are file-scoped:
 * no test here loads the model, so the flag stays false in any order
 * (`--sequence.shuffle` included). The eager-load case (R3) lives in
 * container.test.ts.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRuntime, buildStateRuntime } from "../../src/container.js";
import { NetworkBlockedError, setAllowedOutboundReasons } from "../../src/network.js";
import { collectionNameFor } from "../../src/storage/vectors.js";
import { markModelTrusted } from "../../src/trusted-models.js";
import { makeTestConfig } from "../helpers/config.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

// The factory runs only when something imports the module.
const transformers = vi.hoisted(() => ({ imported: false }));
vi.mock("@huggingface/transformers", () => {
  transformers.imported = true;
  return {
    pipeline: async () => {
      throw new Error("test: the model must not load in this file");
    },
  };
});

let tmp: string;
let dataDir: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = mkTmpDir("loctx-model-boot-");
  dataDir = join(tmp, "data");
  mkdirSync(dataDir, { recursive: true });
  for (const k of ["LOCTX_DATA_DIR", "LOCTX_CONFIG_DIR"]) saved[k] = process.env[k];
  process.env["LOCTX_DATA_DIR"] = dataDir;
  process.env["LOCTX_CONFIG_DIR"] = join(tmp, "cfg");
  setAllowedOutboundReasons([]);
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  setAllowedOutboundReasons([]);
  rmTmpDir(tmp);
});

function localConfig(model: string) {
  return makeTestConfig(join(tmp, "ws"), dataDir, {
    embedding: Object.freeze({
      provider: "huggingface-transformers",
      model,
      normalize: true,
      idleUnloadMinutes: 10,
      threads: 0,
    }),
  });
}

describe("buildRuntime boots without loading the model (#588)", () => {
  it("a trusted registry model boots without importing @huggingface/transformers", async () => {
    markModelTrusted(dataDir, "Xenova/all-MiniLM-L6-v2");
    const runtime = await buildRuntime(localConfig("Xenova/all-MiniLM-L6-v2"));
    try {
      expect(transformers.imported).toBe(false);
      expect(runtime.embeddings.isLoaded?.()).toBe(false);
      const name = collectionNameFor(runtime.embeddings.identity);
      expect(name).toBe("loctx_huggingface-transformers__Xenova-all-MiniLM-L6-v2__d384__n1");
      expect(runtime.state.getCollectionIdentity(name)).toBe(
        "huggingface-transformers|Xenova/all-MiniLM-L6-v2|d=384|n=1",
      );
    } finally {
      await runtime.close();
    }
    expect(transformers.imported).toBe(false);
  });

  it("an off-catalog model with a registered collection boots without importing it", async () => {
    markModelTrusted(dataDir, "someone/custom-model");
    // Seed the collections row a previous index would have written.
    const seeded = {
      provider: "huggingface-transformers",
      model: "someone/custom-model",
      dimension: 512,
      normalize: true,
    };
    const seed = buildStateRuntime(localConfig("someone/custom-model"));
    seed.state.registerCollection(collectionNameFor(seeded), seeded);
    seed.close();
    const runtime = await buildRuntime(localConfig("someone/custom-model"));
    try {
      expect(transformers.imported).toBe(false);
      expect(runtime.embeddings.identity.dimension).toBe(512);
    } finally {
      await runtime.close();
    }
  });

  it("an untrusted model with outbound blocked still fails at boot", async () => {
    await expect(buildRuntime(localConfig("Xenova/all-MiniLM-L6-v2"))).rejects.toBeInstanceOf(
      NetworkBlockedError,
    );
    expect(transformers.imported).toBe(false);
  });
});
