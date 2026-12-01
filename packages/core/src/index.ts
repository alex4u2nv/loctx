/**
 * Public API barrel.
 */

// Deliberately narrow: the Spec constants (INT, STR, BOOL, …) are
// internal building blocks with names too generic to freeze as public
// API. Consumers get the Validator and the Spec contract only.
export { type Spec, Validator } from "./_validate.js";
export * from "./agent-setup/index.js";
export * from "./analyzers/index.js";
export * from "./chunking/index.js";
export * from "./config.js";
export * from "./config-schema.js";
export * from "./config-writer.js";
export * from "./container.js";
export * from "./daemon-client.js";
export * from "./daemon-lock.js";
export * from "./discovery.js";
export * from "./doctor.js";
export * from "./embeddings/index.js";
export * from "./filtering.js";
export * from "./gitignore.js";
export * from "./indexing/index.js";
export * from "./lifecycle/index.js";
export * from "./log.js";
export * from "./maintenance-reclaim.js";
export * from "./models.js";
export * from "./network.js";
export * from "./paths.js";
export * from "./pkg-version.js";
export * from "./power.js";
export * from "./retrieval/index.js";
export * from "./storage/index.js";
export * from "./tool-inputs.js";
export * from "./tools.js";
export * from "./trusted-models.js";
export * from "./ulimit.js";
export * from "./usage.js";
export * from "./watcher/index.js";
