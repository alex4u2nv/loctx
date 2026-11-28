/**
 * ONNX intra-op thread count for the local embedding model (#590).
 */

import { availableParallelism } from "node:os";

/** 0 = auto: half the available cores, at least 1. */
export function resolveEmbeddingThreads(
  configured: number,
  cores: number = availableParallelism(),
): number {
  return configured > 0 ? configured : Math.max(1, Math.floor(cores / 2));
}
