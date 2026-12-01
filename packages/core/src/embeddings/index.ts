export { type EmbeddingProvider, FakeEmbeddingProvider } from "./base.js";
export {
  DEFAULT_LOCAL_MODEL,
  EmbeddingDimensionMismatchError,
  type FeatureExtractionPipeline,
  LOCAL_PROVIDER_ID,
  LocalEmbeddingProvider,
  type PipelineOptions,
} from "./local.js";
export {
  EMBEDDING_REGISTRY,
  type EmbeddingModelInfo,
  type EmbeddingPooling,
  type EmbeddingUseCase,
  findModel,
} from "./registry.js";
export { resolveEmbeddingThreads } from "./threads.js";
