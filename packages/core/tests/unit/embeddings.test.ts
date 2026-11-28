import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMBEDDING_REGISTRY,
  EmbeddingDimensionMismatchError,
  FakeEmbeddingProvider,
  type FeatureExtractionPipeline,
  findModel,
  LocalEmbeddingProvider,
  type PipelineOptions,
  resolveEmbeddingThreads,
} from "../../src/embeddings/index.js";
import { collectionSuffix, identityToString } from "../../src/models.js";
import { NetworkBlockedError, setAllowedOutboundReasons } from "../../src/network.js";
import { collectionNameFor } from "../../src/storage/vectors.js";

// The load gate passes via the in-process allow flag (no trusted-models store).
beforeEach(() => setAllowedOutboundReasons(["model-download"]));
afterEach(() => setAllowedOutboundReasons([]));

interface FakePipelineOptions {
  readonly dimension: number;
  /** Called once per input text with the pipeline options. */
  readonly onCall?: (text: string, options: { pooling: string }) => void;
  /** Per-instance dispose; default resolves immediately. */
  readonly dispose?: () => Promise<void>;
  /** Awaited before each embed call returns (lets a test hold a call in flight). */
  readonly gate?: () => Promise<void>;
}

/**
 * Counting stand-in for the transformers.js pipeline. Vectors are a pure
 * function of the input text, so a reloaded pipeline returns exactly what
 * the first one did.
 */
function fakePipelineFactory(opts: FakePipelineOptions) {
  const counts = { loads: 0, probes: 0, embeds: 0, disposes: 0 };
  const loadedModels: string[] = [];
  const vectorFor = (text: string): number[] =>
    Array.from({ length: opts.dimension }, (_, i) => ((text.length * 31 + i * 7) % 97) / 97);
  const load = vi.fn(async (model: string, _options: PipelineOptions) => {
    counts.loads += 1;
    loadedModels.push(model);
    const pipe = (async (texts: string | string[], options: { pooling: string }) => {
      const arr = Array.isArray(texts) ? texts : [texts];
      for (const t of arr) opts.onCall?.(t, options);
      if (arr[0] === "loctx-init-probe") counts.probes += 1;
      else counts.embeds += 1;
      if (opts.gate !== undefined) await opts.gate();
      return {
        data: new Float32Array(arr.length * opts.dimension),
        dims: [arr.length, opts.dimension],
        tolist: () => arr.map(vectorFor),
      };
    }) as FeatureExtractionPipeline;
    pipe.dispose = async () => {
      counts.disposes += 1;
      await opts.dispose?.();
    };
    return pipe;
  });
  return { load, counts, loadedModels };
}

/** Drain pending microtasks (promise chains) without advancing fake time. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe("FakeEmbeddingProvider", () => {
  it("identity is stable", () => {
    const p = new FakeEmbeddingProvider({ dimension: 16 });
    expect(p.identity.dimension).toBe(16);
    expect(p.identity.provider).toBe("fake");
  });

  it("is deterministic", async () => {
    const p = new FakeEmbeddingProvider({ dimension: 8 });
    const a = await p.embedQuery("hello");
    const b = await p.embedQuery("hello");
    expect(a).toEqual(b);
  });

  it("distinguishes inputs", async () => {
    const p = new FakeEmbeddingProvider({ dimension: 8 });
    expect(await p.embedQuery("alpha")).not.toEqual(await p.embedQuery("beta"));
  });

  it("normalizes by default", async () => {
    const p = new FakeEmbeddingProvider({ dimension: 16 });
    const v = await p.embedQuery("normalize me");
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 5);
  });

  it("batch matches individual calls", async () => {
    const p = new FakeEmbeddingProvider({ dimension: 8 });
    const batch = await p.embedDocuments(["a", "b", "c"]);
    const each = [await p.embedQuery("a"), await p.embedQuery("b"), await p.embedQuery("c")];
    expect(batch).toEqual(each);
  });
});

describe("EMBEDDING_REGISTRY metadata", () => {
  it("every entry declares license, pooling, and dtype", () => {
    for (const m of EMBEDDING_REGISTRY) {
      expect(m.license, m.name).toMatch(/\S/);
      expect(["mean", "cls"], m.name).toContain(m.pooling);
      expect(m.dtype, m.name).toMatch(/\S/);
    }
  });

  it("gte-modernbert is CLS-pooled 8-bit apache (2025-gen entry)", () => {
    const m = findModel("Alibaba-NLP/gte-modernbert-base");
    expect(m).not.toBeNull();
    expect(m?.pooling).toBe("cls");
    expect(m?.dtype).toBe("q8");
    expect(m?.license).toBe("apache-2.0");
    expect(m?.dimension).toBe(768);
  });

  it("embeddinggemma carries asymmetric task prefixes and the gemma license", () => {
    const m = findModel("onnx-community/embeddinggemma-300m-ONNX");
    expect(m).not.toBeNull();
    expect(m?.queryPrefix).toBe("task: search result | query: ");
    expect(m?.documentPrefix).toBe("title: none | text: ");
    expect(m?.license).toBe("gemma");
    expect(m?.pooling).toBe("mean");
  });
});

describe("LocalEmbeddingProvider registry resolution", () => {
  // Constructor-level only: no model download happens until embed/ensureReady.
  it("resolves pooling and dtype from the catalog entry", () => {
    const p = new LocalEmbeddingProvider({ modelName: "Alibaba-NLP/gte-modernbert-base" });
    expect(p.pooling).toBe("cls");
    expect(p.dtype).toBe("q8");
  });

  it("falls back to mean/fp32 for off-catalog model names", () => {
    const p = new LocalEmbeddingProvider({ modelName: "someone/custom-model" });
    expect(p.pooling).toBe("mean");
    expect(p.dtype).toBe("fp32");
  });

  it("default model keeps the historical mean/fp32 behaviour", () => {
    const p = new LocalEmbeddingProvider();
    expect(p.modelName).toBe("Xenova/all-MiniLM-L6-v2");
    expect(p.pooling).toBe("mean");
    expect(p.dtype).toBe("fp32");
  });

  it("applies queryPrefix to queries and documentPrefix to documents — never crossed", async () => {
    const seen: string[] = [];
    const harness = fakePipelineFactory({
      dimension: 768,
      onCall: (t, o) => seen.push(`${o.pooling}|${t}`),
    });
    const p = new LocalEmbeddingProvider({
      modelName: "onnx-community/embeddinggemma-300m-ONNX",
      loadPipeline: harness.load,
    });

    await p.embedDocuments(["const x = 1"]);
    await p.embedQuery("where is x defined");
    expect(seen).toEqual([
      "mean|loctx-init-probe",
      "mean|title: none | text: const x = 1",
      "mean|task: search result | query: where is x defined",
    ]);
  });
});

describe("LocalEmbeddingProvider identity without a load (#588)", () => {
  it("registry models expose identity without calling loadPipeline", () => {
    for (const m of EMBEDDING_REGISTRY) {
      const harness = fakePipelineFactory({ dimension: m.dimension });
      const p = new LocalEmbeddingProvider({ modelName: m.name, loadPipeline: harness.load });
      expect(p.identity).toEqual({
        provider: "huggingface-transformers",
        model: m.name,
        dimension: m.dimension,
        normalize: true,
      });
      expect(p.knownIdentity()).toBe(p.identity);
      expect(p.isLoaded()).toBe(false);
      expect(harness.load).not.toHaveBeenCalled();
    }
  });

  it("off-catalog models use knownDimension, else throw the historical message", () => {
    const harness = fakePipelineFactory({ dimension: 512 });
    const known = new LocalEmbeddingProvider({
      modelName: "someone/custom-model",
      knownDimension: 512,
      loadPipeline: harness.load,
    });
    expect(known.identity.dimension).toBe(512);
    const unknown = new LocalEmbeddingProvider({
      modelName: "someone/custom-model",
      loadPipeline: harness.load,
    });
    expect(unknown.knownIdentity()).toBeNull();
    expect(() => unknown.identity).toThrow(
      "EmbeddingIdentity not yet known — call ensureReady() or embedQuery() first.",
    );
    expect(harness.load).not.toHaveBeenCalled();
  });

  it("the registry dimension wins over a conflicting knownDimension", () => {
    const p = new LocalEmbeddingProvider({
      modelName: "Xenova/all-MiniLM-L6-v2",
      knownDimension: 999,
    });
    expect(p.identity.dimension).toBe(384);
  });

  it("collection names and identity strings match the probe-derived fixtures", () => {
    // Recorded from the pre-#588 probe-derived identities. A wrong registry
    // dimension would silently move an existing index to a new table.
    const fixtures: Record<string, string> = {
      "Xenova/all-MiniLM-L6-v2": "huggingface-transformers|Xenova/all-MiniLM-L6-v2|d=384|n=1",
      "Xenova/bge-small-en-v1.5": "huggingface-transformers|Xenova/bge-small-en-v1.5|d=384|n=1",
      "Xenova/all-mpnet-base-v2": "huggingface-transformers|Xenova/all-mpnet-base-v2|d=768|n=1",
      "Xenova/jina-embeddings-v2-base-code":
        "huggingface-transformers|Xenova/jina-embeddings-v2-base-code|d=768|n=1",
      "Alibaba-NLP/gte-modernbert-base":
        "huggingface-transformers|Alibaba-NLP/gte-modernbert-base|d=768|n=1",
      "onnx-community/embeddinggemma-300m-ONNX":
        "huggingface-transformers|onnx-community/embeddinggemma-300m-ONNX|d=768|n=1",
    };
    expect(Object.keys(fixtures).sort()).toEqual(EMBEDDING_REGISTRY.map((m) => m.name).sort());
    for (const m of EMBEDDING_REGISTRY) {
      const identity = new LocalEmbeddingProvider({ modelName: m.name }).knownIdentity();
      expect(identity).not.toBeNull();
      if (identity === null) continue;
      expect(identityToString(identity)).toBe(fixtures[m.name]);
      expect(collectionNameFor(identity)).toBe(`loctx_${collectionSuffix(identity)}`);
    }
    // Spot-check full table names an existing install already has on disk.
    expect(collectionNameFor(new LocalEmbeddingProvider().identity)).toBe(
      "loctx_huggingface-transformers__Xenova-all-MiniLM-L6-v2__d384__n1",
    );
    expect(
      collectionNameFor(
        new LocalEmbeddingProvider({ modelName: "Alibaba-NLP/gte-modernbert-base" }).identity,
      ),
    ).toBe("loctx_huggingface-transformers__Alibaba-NLP-gte-modernbert-base__d768__n1");
  });

  it("assertLoadable throws NetworkBlockedError for an untrusted model with outbound blocked", () => {
    setAllowedOutboundReasons([]);
    const p = new LocalEmbeddingProvider({ modelName: "Xenova/all-MiniLM-L6-v2" });
    expect(() => p.assertLoadable()).toThrow(NetworkBlockedError);
  });
});

describe("LocalEmbeddingProvider load, probe, and idle unload (#588)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const MODEL = "Xenova/all-MiniLM-L6-v2";
  const IDLE_MS = 60_000;

  function provider(harness: ReturnType<typeof fakePipelineFactory>, idleMs = IDLE_MS) {
    return new LocalEmbeddingProvider({
      modelName: MODEL,
      loadPipeline: harness.load,
      idleUnloadMs: () => idleMs,
      onProgress: () => undefined,
    });
  }

  it("first embed loads and probes once; the second reuses the pipeline", async () => {
    const harness = fakePipelineFactory({ dimension: 384 });
    const p = provider(harness);
    await p.embedQuery("one");
    await p.embedDocuments(["two", "three"]);
    expect(harness.counts.loads).toBe(1);
    expect(harness.counts.probes).toBe(1);
    expect(harness.load.mock.calls[0]?.[1].dtype).toBe("fp32");
    expect(p.isLoaded()).toBe(true);
  });

  it("a probe dimension that differs from the known one rejects, and the next call retries", async () => {
    const harness = fakePipelineFactory({ dimension: 512 });
    const p = provider(harness);
    await expect(p.embedQuery("x")).rejects.toBeInstanceOf(EmbeddingDimensionMismatchError);
    expect(p.isLoaded()).toBe(false);
    await expect(p.embedQuery("x")).rejects.toBeInstanceOf(EmbeddingDimensionMismatchError);
    expect(harness.counts.loads).toBe(2);
  });

  it("an unknown off-catalog model learns its identity from the probe", async () => {
    const harness = fakePipelineFactory({ dimension: 256 });
    const p = new LocalEmbeddingProvider({
      modelName: "someone/custom-model",
      loadPipeline: harness.load,
      onProgress: () => undefined,
    });
    await expect(p.ensureReady()).resolves.toEqual({
      provider: "huggingface-transformers",
      model: "someone/custom-model",
      dimension: 256,
      normalize: true,
    });
  });

  it("unloads after the idle delay and keeps the identity", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const harness = fakePipelineFactory({ dimension: 384 });
    const p = provider(harness);
    const before = p.identity;
    await p.embedQuery("hello");
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(harness.counts.disposes).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.counts.disposes).toBe(1);
    expect(p.isLoaded()).toBe(false);
    expect(p.identity).toBe(before);
    expect(errors).toHaveBeenCalledWith("[embeddings] model unloaded after 1m idle");
  });

  it("reloads transparently after an unload without probing again; vectors match", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const harness = fakePipelineFactory({ dimension: 384 });
    const p = provider(harness);
    const first = await p.embedDocuments(["alpha", "beta"]);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(p.isLoaded()).toBe(false);
    const second = await p.embedDocuments(["alpha", "beta"]);
    expect(second).toEqual(first);
    expect(harness.counts.loads).toBe(2);
    expect(harness.counts.probes).toBe(1);
    expect(p.isLoaded()).toBe(true);
  });

  it("never unloads under an in-flight call; re-arms when it finishes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let release: () => void = () => undefined;
    let holding = false;
    const harness = fakePipelineFactory({
      dimension: 384,
      gate: () =>
        holding
          ? new Promise<void>((r) => {
              release = r;
            })
          : Promise.resolve(),
    });
    const p = provider(harness);
    await p.embedQuery("warm"); // arms the timer
    holding = true;
    const long = p.embedQuery("long");
    await flush();
    await vi.advanceTimersByTimeAsync(IDLE_MS * 3);
    expect(harness.counts.disposes).toBe(0);
    expect(p.isLoaded()).toBe(true);
    holding = false;
    release();
    await long;
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(harness.counts.disposes).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.counts.disposes).toBe(1);
  });

  it("a load that starts while dispose is pending waits for it to settle", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let finishDispose: () => void = () => undefined;
    const order: string[] = [];
    const harness = fakePipelineFactory({
      dimension: 384,
      dispose: () =>
        new Promise<void>((r) => {
          finishDispose = () => {
            order.push("dispose-settled");
            r();
          };
        }),
    });
    const p = provider(harness);
    await p.embedQuery("warm");
    await vi.advanceTimersByTimeAsync(IDLE_MS); // idle unload starts; dispose pending
    expect(harness.counts.disposes).toBe(1);
    const original = harness.load.getMockImplementation();
    harness.load.mockImplementation(async (m, o) => {
      order.push("load");
      return (original as NonNullable<typeof original>)(m, o);
    });
    const next = p.embedQuery("again");
    await flush();
    expect(harness.counts.loads).toBe(1); // still waiting on dispose
    finishDispose();
    await next;
    expect(order).toEqual(["dispose-settled", "load"]);
    expect(harness.counts.loads).toBe(2);
  });

  it("a hung idle dispose logs once and turns idle unloading off for the process", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const harness = fakePipelineFactory({
      dimension: 384,
      dispose: () => new Promise(() => undefined),
    });
    const p = provider(harness);
    await p.embedQuery("warm");
    await vi.advanceTimersByTimeAsync(IDLE_MS); // dispose starts, never resolves
    await vi.advanceTimersByTimeAsync(5_000); // dispose timeout
    const hung = errors.mock.calls.filter((c) => String(c[0]).includes("hung past"));
    expect(hung).toHaveLength(1);
    expect(String(hung[0]?.[0])).toContain("Idle unload disabled for this process");
    // Next call reloads (a second session) and never idle-unloads again.
    await p.embedQuery("again");
    expect(harness.counts.loads).toBe(2);
    await vi.advanceTimersByTimeAsync(IDLE_MS * 10);
    expect(harness.counts.disposes).toBe(1);
    expect(p.isLoaded()).toBe(true);
    expect(errors.mock.calls.filter((c) => String(c[0]).includes("hung past"))).toHaveLength(1);
  });

  it("idleUnloadMs of 0 never unloads", async () => {
    const harness = fakePipelineFactory({ dimension: 384 });
    const p = provider(harness, 0);
    await p.embedQuery("x");
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(harness.counts.disposes).toBe(0);
    expect(p.isLoaded()).toBe(true);
  });

  it("reads idleUnloadMs on every arm, so a changed value applies next time", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const harness = fakePipelineFactory({ dimension: 384 });
    let ms = 0;
    const p = new LocalEmbeddingProvider({
      modelName: MODEL,
      loadPipeline: harness.load,
      idleUnloadMs: () => ms,
      onProgress: () => undefined,
    });
    await p.embedQuery("x");
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(harness.counts.disposes).toBe(0);
    ms = IDLE_MS;
    await p.embedQuery("y");
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(harness.counts.disposes).toBe(1);
  });

  it("ensureReady loads even when the identity is known, and arms the idle timer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const harness = fakePipelineFactory({ dimension: 384 });
    const p = provider(harness);
    expect(p.isLoaded()).toBe(false);
    await expect(p.ensureReady()).resolves.toBe(p.identity);
    expect(harness.counts.loads).toBe(1);
    expect(p.isLoaded()).toBe(true);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(p.isLoaded()).toBe(false);
  });

  it("dispose clears the timer and releases the session", async () => {
    const harness = fakePipelineFactory({ dimension: 384 });
    const p = provider(harness);
    await p.embedQuery("x");
    await p.dispose();
    expect(harness.counts.disposes).toBe(1);
    expect(p.isLoaded()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(p.identity.dimension).toBe(384);
  });

  it("the load gate still applies to a lazy load", async () => {
    setAllowedOutboundReasons([]);
    const harness = fakePipelineFactory({ dimension: 384 });
    const p = provider(harness);
    await expect(p.embedQuery("x")).rejects.toBeInstanceOf(NetworkBlockedError);
    expect(harness.load).not.toHaveBeenCalled();
  });
});

describe("ONNX intra-op thread cap (#590)", () => {
  const MODEL = "Xenova/all-MiniLM-L6-v2";

  it("passes intraOpThreads to the pipeline as session_options.intraOpNumThreads", async () => {
    const harness = fakePipelineFactory({ dimension: 384 });
    const p = new LocalEmbeddingProvider({
      modelName: MODEL,
      loadPipeline: harness.load,
      intraOpThreads: () => 3,
      onProgress: () => undefined,
    });
    await p.embedQuery("x");
    expect(harness.load.mock.calls[0]?.[1].session_options).toEqual({ intraOpNumThreads: 3 });
  });

  it("omits session_options when the getter returns 0 or is absent", async () => {
    for (const intraOpThreads of [() => 0, undefined]) {
      const harness = fakePipelineFactory({ dimension: 384 });
      const p = new LocalEmbeddingProvider({
        modelName: MODEL,
        loadPipeline: harness.load,
        ...(intraOpThreads !== undefined ? { intraOpThreads } : {}),
        onProgress: () => undefined,
      });
      await p.embedQuery("x");
      expect(harness.load.mock.calls[0]?.[1]).not.toHaveProperty("session_options");
    }
  });

  it("resolveEmbeddingThreads: 0 = half the cores, at least 1; a positive value wins", () => {
    expect(resolveEmbeddingThreads(0, 1)).toBe(1);
    expect(resolveEmbeddingThreads(0, 14)).toBe(7);
    expect(resolveEmbeddingThreads(5, 14)).toBe(5);
    expect(resolveEmbeddingThreads(0)).toBeGreaterThanOrEqual(1);
  });
});
