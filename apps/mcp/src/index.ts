/**
 * Library entry — re-exports the transport-agnostic tool registry so other
 * workspace apps (e.g. apps/web's MCP route) can wire the same handlers
 * into their own transport.
 */

export { ToolBackend, type ToolBackendOptions } from "./backend.js";
export {
  type BridgeTarget,
  BridgeTransportError,
  bridgeTargetFrom,
  DaemonBridge,
  isBridgeTransportError,
} from "./bridge.js";
export {
  ADMIN_TOOL_DEFINITION,
  type AdminAction,
  type AdminInput,
  type AdminOptions,
  type AdminOutput,
  dispatchToolCall,
  type IndexHealth,
  listToolsResult,
  type RefreshInput,
  type RefreshOutput,
  registerTools,
  type SearchInput,
  type StatusInput,
  type StatusOutput,
  TOOL_DEFINITIONS,
  ToolError,
  tools,
  withProcessFaults,
} from "./registry.js";
