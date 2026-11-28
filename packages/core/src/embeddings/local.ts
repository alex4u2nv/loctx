/**
 * Local sentence-embedding provider via @huggingface/transformers (ONNX).
 *
 * The model is loaded lazily on first embed. Importing this module is
 * cheap, and so is reading `identity` for a registry model or one whose
 * collection is already registered: the dimension is known without the
 * model (#588). Only `embedDocuments`, `embedQuery`, and `ensureReady`
 * pull in the transformers runtime and build the ONNX session. After
 * `idleUnloadMs` with no embed in flight the session is released; the
 * next embed reloads it transparently.
 */

import type { EmbeddingIdentity } from "../models.js";
import { requireOutboundAllowed } from "../network.js";
import { isModelTrusted } from "../trusted-models.js";
import type { EmbeddingProvider } from "./base.js";
import { type EmbeddingPooling, findModel } from "./registry.js";

export const DEFAULT_LOCAL_MODEL = "Xenova/all-MiniLM-L6-v2";

/** Provider id recorded in every local identity and collection row. */
export const LOCAL_PROVIDER_ID = "huggingface-transformers";

/** The slice of the transformers.js feature-extraction pipeline loctx uses. */
export interface FeatureExtractionPipeline {
  (
    texts: string | string[],
    options: {
      pooling: "mean" | "cls";
      normalize: boolean;
      /** When true, the tokenizer caps at the model's max_position_embeddings (#365). */
      truncation?: boolean;
    },
  ): Promise<{ data: Float32Array; dims: number[]; tolist(): number[][] }>;
  /** Releases the ONNX session. Absent on very old transformers.js builds. */
  dispose?(): Promise<void>;
}

/** Options handed to the pipeline factory. */
export interface PipelineOptions {
  readonly dtype: string;
  readonly progress_callback: (event: ProgressEvent) => void;
  /** Forwarded by transformers.js into `InferenceSession.create` (#590). */
  readonly session_options?: { readonly intraOpNumThreads?: number };
}

export interface ProgressEvent {
  readonly status: string; // "initiate" | "download" | "progress" | "done" | "ready" | ...
  readonly file?: string;
  readonly progress?: number; // 0..100
  readonly loaded?: number; // bytes
  readonly total?: number; // bytes
}

/**
 * The first pipeline load in a process probed a dimension that differs
 * from the one known up front (registry entry or collections row). The
 * index would be written under the wrong collection, so the load fails.
 */
export class EmbeddingDimensionMismatchError extends Error {
  constructor(
    readonly model: string,
    readonly expected: number,
    readonly actual: number,
  ) {
    super(
      `Embedding model ${model} produced ${actual}-dim vectors, but ${expected} was expected (from the model registry or the registered collection). Fix the registry entry or run \`loctx reset index --force\` to rebuild.`,
    );
    this.name = "EmbeddingDimensionMismatchError";
  }
}

/**
 * Maximum number of inputs sent to the ONNX pipeline in a single call.
 * See `embedDocuments` for the reasoning — the pipeline batches inputs
 * into one fused tensor, so the per-call cost grows roughly as
 * `batch_size * sequence_length^2`. 8 keeps the worst-case batch
 * predictable on the CPU-only path; tune via LOCTX_EMBED_BATCH_SIZE.
 */
const EMBED_BATCH_SIZE = (() => {
  const raw = process.env["LOCTX_EMBED_BATCH_SIZE"];
  if (raw === undefined || raw === "") return 8;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 8;
})();

export interface LocalProviderOptions {
  readonly modelName?: string;
  readonly normalize?: boolean;
  /** Called for every HF download/load progress event. Defaults to a tiny
   *  stderr printer that emits one banner the first time a model file
   *  starts downloading and a "ready" line when load completes. Pass
   *  ``() => undefined`` to silence. */
  readonly onProgress?: (event: ProgressEvent) => void;
  /**
   * loctx data dir. When set, the load gate consults the trusted-models
   * store at `<dataDir>/trusted-models.json` and skips the network gate
   * for models the user has previously downloaded via `loctx model
   * download`. Without it, every load goes through the gate.
   */
  readonly dataDir?: string;
  /**
   * Output dimension known without loading (collections row). The
   * registry entry wins when the model is in the catalog.
   */
  readonly knownDimension?: number;
  /**
   * Idle unload delay in ms, read on every arm so a hot-reloaded value
   * applies. 0 = never. Default `() => 0`.
   */
  readonly idleUnloadMs?: () => number;
  /**
   * Intra-op thread count, read at each pipeline load so a hot-reloaded
   * value applies at the next load (#590). 0 or absent = ONNX Runtime's
   * own default (all cores).
   */
  readonly intraOpThreads?: () => number;
  /** Test seam: replaces the dynamic import + `pipeline()` call. */
  readonly loadPipeline?: (
    model: string,
    options: PipelineOptions,
  ) => Promise<FeatureExtractionPipeline>;
}

type UnloadReason = "idle" | "shutdown";

/** Default factory: lazy import keeps transformers out of cold-path tooling. */
async function importPipeline(
  model: string,
  options: PipelineOptions,
): Promise<FeatureExtractionPipeline> {
  const { pipeline } = (await import("@huggingface/transformers")) as unknown as {
    pipeline: (
      task: string,
      model: string,
      options?: PipelineOptions,
    ) => Promise<FeatureExtractionPipeline>;
  };
  return pipeline("feature-extraction", model, options);
}

export class LocalEmbeddingProvider implements EmbeddingProvider {
  public readonly modelName: string;
  public readonly normalize: boolean;
  public readonly pooling: EmbeddingPooling;
  public readonly dtype: string;
  private readonly queryPrefix: string;
  private readonly documentPrefix: string;
  private readonly knownDimension: number | null;
  private readonly preIdentity: EmbeddingIdentity | null;
  private readonly idleUnloadMs: () => number;
  private readonly intraOpThreads: () => number;
  private readonly loadPipelineImpl: NonNullable<LocalProviderOptions["loadPipeline"]>;

  private pipelineP: Promise<FeatureExtractionPipeline> | null = null;
  private unloading: Promise<void> | null = null;
  private inFlight = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private idleUnloadDisabled = false;
  private dimensionVerified = false;
  private cachedIdentity: EmbeddingIdentity | null = null;
  private readonly onProgress: (event: ProgressEvent) => void;
  private readonly dataDir: string | null;

  constructor(options: LocalProviderOptions = {}) {
    this.modelName = options.modelName ?? DEFAULT_LOCAL_MODEL;
    this.normalize = options.normalize ?? true;
    // Model-specific runtime knobs come from the curated registry: CLS-
    // pooled models (GTE family) are wrong under mean pooling, quantized
    // variants (q8) are the honest size/speed choice for some entries, and
    // asymmetric models (EmbeddingGemma) require task prefixes to hit
    // their published retrieval quality. Off-catalog model names fall back
    // to the historical defaults (mean / fp32 / no prefixes).
    const info = findModel(this.modelName);
    this.pooling = info?.pooling ?? "mean";
    this.dtype = info?.dtype ?? "fp32";
    this.queryPrefix = info?.queryPrefix ?? "";
    this.documentPrefix = info?.documentPrefix ?? "";
    this.onProgress = options.onProgress ?? defaultProgressLogger(info?.sizeMB ?? null);
    this.dataDir = options.dataDir ?? null;
    // The registry is curated and wins; a collections-derived value only
    // fills in for off-catalog models.
    this.knownDimension = info?.dimension ?? options.knownDimension ?? null;
    this.preIdentity = this.knownDimension === null ? null : this.identityFor(this.knownDimension);
    this.idleUnloadMs = options.idleUnloadMs ?? (() => 0);
    this.intraOpThreads = options.intraOpThreads ?? (() => 0);
    this.loadPipelineImpl = options.loadPipeline ?? importPipeline;
  }

  /** Identity without loading; null only for an off-catalog model never seen before. */
  knownIdentity(): EmbeddingIdentity | null {
    return this.cachedIdentity ?? this.preIdentity;
  }

  get identity(): EmbeddingIdentity {
    const identity = this.knownIdentity();
    if (identity === null) {
      throw new Error(
        "EmbeddingIdentity not yet known — call ensureReady() or embedQuery() first.",
      );
    }
    return identity;
  }

  /**
   * Synchronous trusted-model / outbound gate. Throws NetworkBlockedError.
   *
   * The HF cache may already hold the model, but we can't tell from
   * outside the library. Two-stage check:
   *   1. If the user has previously downloaded this model via
   *      `loctx model download`, the trusted-models store records it
   *      and we skip the gate. The earlier explicit consent stands.
   *   2. Otherwise require an in-process allow flag (set by
   *      `loctx model download` itself + the init wizard).
   */
  assertLoadable(): void {
    const trusted = this.dataDir !== null && isModelTrusted(this.dataDir, this.modelName);
    if (!trusted) requireOutboundAllowed("model-download", this.modelName);
  }

  /** Load the pipeline (downloading weights if needed). Always loads. */
  async ensureReady(): Promise<EmbeddingIdentity> {
    await this.withPipeline(async () => undefined);
    return this.identity;
  }

  /** True while an ONNX session is loaded or loading (and not being released). */
  isLoaded(): boolean {
    return this.pipelineP !== null && this.unloading === null;
  }

  async embedDocuments(texts: ReadonlyArray<string>): Promise<number[][]> {
    return this.embedBatch(texts.map((t) => this.documentPrefix + t));
  }

  async embedQuery(text: string): Promise<number[]> {
    // Queries get their own prefix (asymmetric-retrieval models embed the
    // two sides differently) — never the document prefix, which is why
    // this no longer delegates to embedDocuments().
    const [embedding] = await this.embedBatch([this.queryPrefix + text]);
    if (embedding === undefined) {
      throw new Error("Empty embedding result");
    }
    return embedding;
  }

  private async embedBatch(texts: ReadonlyArray<string>): Promise<number[][]> {
    if (texts.length === 0) return [];
    return this.withPipeline(async (pipe) => {
      // Two guards against the long-batch pause pattern in #365:
      //
      // 1. `truncation: true` — without it, transformers.js will tokenize
      //    very long inputs through a sliding window or refuse, both of
      //    which produce unpredictable latency. With it the tokenizer
      //    caps at the model's max_position_embeddings (512 for
      //    MiniLM-L6-v2). Tail content beyond that is dropped; the
      //    leading 512 tokens are usually the most signal-dense part of
      //    a code chunk anyway (function header, class definition).
      //
      // 2. Internal batching at `EMBED_BATCH_SIZE` (default 8) — sending
      //    a 38-chunk file as one batch made ONNX build an attention
      //    matrix proportional to (N * seq_len^2), causing 5+ minute
      //    pauses when N was large and chunks were near max-length.
      //    Splitting into chunks of 8 means worst-case batch cost is
      //    predictable. Override via LOCTX_EMBED_BATCH_SIZE for tuning.
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
        const slice = texts.slice(i, i + EMBED_BATCH_SIZE);
        const result = await pipe([...slice], {
          pooling: this.pooling,
          normalize: this.normalize,
          truncation: true,
        });
        out.push(...result.tolist());
      }
      return out;
    });
  }

  /**
   * Run `work` against a loaded pipeline. Counts as in flight for the
   * whole call, so the idle timer can neither fire nor unload under it;
   * the timer re-arms when the last call leaves.
   */
  private async withPipeline<T>(work: (pipe: FeatureExtractionPipeline) => Promise<T>): Promise<T> {
    this.inFlight += 1;
    this.clearIdleTimer();
    try {
      return await work(await this.load());
    } finally {
      this.inFlight -= 1;
      if (this.inFlight === 0) this.armIdleTimer();
    }
  }

  private load(): Promise<FeatureExtractionPipeline> {
    if (this.pipelineP !== null) return this.pipelineP;
    const p = (async () => {
      // Never hold two sessions because of a slow release (R10).
      if (this.unloading !== null) await this.unloading;
      this.assertLoadable();
      const threads = this.intraOpThreads();
      const pipe = await this.loadPipelineImpl(this.modelName, {
        // Explicit dtype suppresses HF's "default dtype (fp32) for cpu"
        // notice and makes the choice visible. Registry entries may pin a
        // quantized variant (q8) where fp32 would be a 600MB+ download.
        dtype: this.dtype,
        progress_callback: this.onProgress,
        // Cap ONNX's intra-op pool so an index pass leaves cores for the
        // editor and the build (#590).
        ...(threads > 0 ? { session_options: { intraOpNumThreads: threads } } : {}),
      });
      if (!this.dimensionVerified) await this.verifyDimension(pipe);
      return pipe;
    })();
    this.pipelineP = p;
    // A failed load must not stick: the next call retries.
    p.catch(() => {
      if (this.pipelineP === p) this.pipelineP = null;
    });
    return p;
  }

  /** Probe once per process; the dimension cannot change between reloads. */
  private async verifyDimension(pipe: FeatureExtractionPipeline): Promise<void> {
    const probe = await pipe("loctx-init-probe", {
      pooling: this.pooling,
      normalize: this.normalize,
    });
    const dim = probe.dims.at(-1) ?? probe.data.length;
    if (this.knownDimension !== null && dim !== this.knownDimension) {
      // Best-effort release; the caller sees the mismatch either way.
      pipe.dispose?.().catch(() => undefined);
      throw new EmbeddingDimensionMismatchError(this.modelName, this.knownDimension, dim);
    }
    // Keep the pre-resolved object when there is one: callers may hold it.
    this.cachedIdentity ??= this.preIdentity ?? this.identityFor(dim);
    this.dimensionVerified = true;
  }

  private identityFor(dimension: number): EmbeddingIdentity {
    return Object.freeze({
      provider: LOCAL_PROVIDER_ID,
      model: this.modelName,
      dimension,
      normalize: this.normalize,
    });
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    const ms = this.idleUnloadMs();
    if (ms <= 0 || this.idleUnloadDisabled || this.pipelineP === null) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      // A call started after arming; it re-arms on exit.
      if (this.inFlight > 0) return;
      void this.unloadNow("idle", ms);
    }, ms);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer === null) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /**
   * Release the ONNX session held by the HF pipeline. Keeps the identity;
   * the next embed reloads.
   *
   * Timeout is 5s in normal operation and 30s when `LOCTX_LOG=debug` so
   * the operator gets a fuller picture during teardown debugging.
   * Either bound is generous enough for healthy disposes (typically
   * tens of ms) but short enough that a hung session doesn't pin
   * shutdown. We log when the timeout actually fires so a quietly
   * accumulating leak becomes visible (#213). A hung idle unload turns
   * idle unloading off for the process, so at most two sessions exist.
   */
  private async unloadNow(reason: UnloadReason, idleMs = 0): Promise<void> {
    const promise = this.pipelineP;
    if (promise === null) {
      // Shutdown during an idle unload: wait for it instead of returning early.
      if (this.unloading !== null) await this.unloading;
      return;
    }
    this.pipelineP = null;
    const run = this.releasePipeline(promise, reason, idleMs);
    this.unloading = run;
    try {
      await run;
    } finally {
      if (this.unloading === run) this.unloading = null;
    }
  }

  private async releasePipeline(
    promise: Promise<FeatureExtractionPipeline>,
    reason: UnloadReason,
    idleMs: number,
  ): Promise<void> {
    const timeoutMs = process.env["LOCTX_LOG"] === "debug" ? 30_000 : 5_000;
    try {
      const pipe = await promise;
      if (typeof pipe.dispose !== "function") return;
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        pipe.dispose(),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, timeoutMs);
        }),
      ]);
      clearTimeout(timer);
      if (timedOut) {
        if (reason === "idle") this.idleUnloadDisabled = true;
        const suffix = reason === "idle" ? " Idle unload disabled for this process." : "";
        console.error(
          `[embeddings] pipeline.dispose() hung past ${timeoutMs}ms; abandoning. ONNX session may leak until process exit.${suffix}`,
        );
        return;
      }
      if (reason === "idle") {
        console.error(`[embeddings] model unloaded after ${formatMinutes(idleMs)}m idle`);
      }
    } catch {
      // best-effort — keep going even if the load or dispose throws
    }
  }

  /**
   * Shutdown: stop the idle timer and release the ONNX session. Without
   * this, exiting Node with a warm pipeline produces "mutex lock failed"
   * on stderr (see GH#33).
   */
  async dispose(): Promise<void> {
    this.clearIdleTimer();
    await this.unloadNow("shutdown");
  }
}

function formatMinutes(ms: number): string {
  const minutes = ms / 60_000;
  return Number.isInteger(minutes) ? String(minutes) : minutes.toFixed(2);
}

/**
 * Default progress callback: print a one-time "downloading model" banner
 * the first time HF actually fetches a file, then a "ready" line when
 * load completes. Quiet on cache-hit runs (HF emits status="ready"
 * directly without download events).
 */
function defaultProgressLogger(sizeMB: number | null): (event: ProgressEvent) => void {
  // Stderr only. The stdio MCP transport (`loctx-mcp`) treats stdout as
  // the JSONRPC channel — any console.log here would corrupt the
  // protocol and the agent would drop the connection mid-search. CLI
  // and daemon both prefer stderr for operational logs anyway.
  let announced = false;
  const size = sizeMB === null ? "" : ` (~${sizeMB}MB to your HF cache)`;
  return (event) => {
    if (!announced && event.status === "download") {
      announced = true;
      console.error(`[loctx embeddings] downloading model on first run${size}`);
    }
    if (event.status === "ready") {
      console.error("[loctx embeddings] ready");
    }
  };
}
