export { AnalyzerEventCoalescer } from "./analyzer-events.js";
export {
  type AttachOptions,
  attachProjectWatcher,
  detachProjectWatcher,
  registryWatcherPort,
} from "./attach.js";
export {
  type AnalyzerBatch,
  type AnalyzerBusEvent,
  type HealthBusEvent,
  type RebuildBusEvent,
  type WatcherEvent,
  type WatcherEventKind,
  type WatcherFsEvent,
  watcherBus,
} from "./bus.js";
export {
  type WatcherEntry,
  WatcherRegistry,
  type WatcherSnapshot,
  type WatcherState,
} from "./registry.js";
export { WatcherService, type WatcherServiceOptions } from "./service.js";
