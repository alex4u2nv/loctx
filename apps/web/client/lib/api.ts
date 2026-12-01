/**
 * Thin fetch wrappers. Centralised so a future auth header or base-path
 * change touches one file.
 */

import type {
  AgentRefreshResponse,
  AgentSetupApplyResponse,
  AgentSetupPayload,
  CleanupPayload,
  CodeHealthPayload,
  ConfigPayload,
  ConfigWriteError,
  ConfigWriteRequest,
  ConfigWriteResponse,
  DefinitionSchemaResponse,
  DoctorPayload,
  DuplicatesPayload,
  FindLiteralPayload,
  FindUsagesPayload,
  FindUsagesRequest,
  LifecycleAccepted,
  LifecycleBulkRequest,
  LifecycleBulkResponse,
  LifecyclePayload,
  LifecyclePlanView,
  LifecycleResultView,
  McpLogsPayload,
  McpToolsPayload,
  ModelsPayload,
  ProjectDetailPayload,
  ProjectsPayload,
  QualityReportPayload,
  SearchPayload,
  SearchRequestBody,
  StatusPayload,
  ToolsBackfillResponse,
  ToolsInstallResponse,
  ToolsStatusPayload,
  WatchersPayload,
} from "@shared/contracts";

/**
 * In-flight GET dedupe (#456). Concurrent callers of the same URL share
 * one request — the dashboard fires `api.status()` from both the header
 * StatusChip and the status page on load, and `/api/projects` is the
 * heaviest endpoint in the API. Entries clear when the request settles,
 * so this is NOT a cache: a later call (poll tick, `reload()` after a
 * mutation) always issues a fresh request.
 */
const inFlightGets = new Map<string, Promise<unknown>>();

function getJson<T>(url: string): Promise<T> {
  const pending = inFlightGets.get(url);
  if (pending !== undefined) return pending as Promise<T>;
  const request = (async () => {
    const r = await fetch(url, { headers: { Accept: "application/json" } });
    if (!r.ok) throw new Error(`${r.status} ${r.statusText}: ${await r.text()}`);
    return (await r.json()) as T;
  })().finally(() => inFlightGets.delete(url));
  inFlightGets.set(url, request);
  return request;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const text = await r.text();
    throw new Error(`${r.status} ${r.statusText}: ${text}`);
  }
  return (await r.json()) as T;
}

export const api = {
  status: () => getJson<StatusPayload>("/api/status"),
  projects: () => getJson<ProjectsPayload>("/api/projects"),
  search: (body: SearchRequestBody) => postJson<SearchPayload>("/api/search", body),
  doctor: () => getJson<DoctorPayload>("/api/doctor"),
  projectHealth: (id: string) =>
    getJson<CodeHealthPayload>(`/api/projects/${encodeURIComponent(id)}/health`),
  recomputeHealth: (id: string) =>
    postJson<CodeHealthPayload>(`/api/projects/${encodeURIComponent(id)}/health/recompute`, {}),
  projectQuality: (id: string, limit = 20, rule = "") =>
    getJson<QualityReportPayload>(
      `/api/projects/${encodeURIComponent(id)}/quality?limit=${limit}${rule !== "" ? `&rule=${encodeURIComponent(rule)}` : ""}`,
    ),
  findDuplicates: (projectId: string, minMembers = 2) =>
    getJson<DuplicatesPayload>(
      `/api/find-duplicates?project=${encodeURIComponent(projectId)}&min_members=${minMembers}`,
    ),
  mcpTools: () => getJson<McpToolsPayload>("/api/mcp-tools"),
  config: () => getJson<ConfigPayload>("/api/config"),
  toolsStatus: () => getJson<ToolsStatusPayload>("/api/tools/status"),
  // Returns the response on both success (200) and failure (500) instead
  // of throwing — the endpoint always emits a ToolsInstallResponse with
  // an install `log`, and the Tools card shows it either way. Callers
  // branch on `.ok`.
  toolsInstall: async (tool: string): Promise<ToolsInstallResponse> => {
    const r = await fetch("/api/tools/install", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ tool }),
    });
    return (await r.json()) as ToolsInstallResponse;
  },
  toolsBackfill: (tool: string) => postJson<ToolsBackfillResponse>("/api/tools/backfill", { tool }),
  definitionsAddSchema: (body: { url?: string; content?: string; name?: string }) =>
    postJson<DefinitionSchemaResponse>("/api/definitions/schema", body),
  definitionsGenerateSchema: () =>
    postJson<DefinitionSchemaResponse>("/api/definitions/schema/generate", {}),
  agentSetup: (path: string) =>
    getJson<AgentSetupPayload>(`/api/agent-setup?path=${encodeURIComponent(path)}`),
  agentSetupApply: (path: string, agents: ReadonlyArray<string>) =>
    postJson<AgentSetupApplyResponse>("/api/agent-setup", { path, agents }),
  agentSetupRefresh: () => postJson<AgentRefreshResponse>("/api/agent-setup/refresh", {}),
  compact: () =>
    postJson<{ ok: true; beforeBytes: number; afterBytes: number; freedBytes: number }>(
      "/api/compact",
      {},
    ),
  configWrite: async (body: ConfigWriteRequest): Promise<ConfigWriteResponse> => {
    // Server returns 400 + ConfigWriteError on validation failure; surface
    // the parsed errors as a thrown Error so the form can show them.
    const r = await fetch("/api/config/write", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      const text = await r.text();
      try {
        const parsed = JSON.parse(text) as ConfigWriteError | { error: string };
        if ("errors" in parsed) {
          throw new Error(
            parsed.errors.map((e) => `${e.key}: ${e.message}`).join("; ") || "validation failed",
          );
        }
        throw new Error(parsed.error ?? text);
      } catch (e) {
        if (e instanceof Error) throw e;
        throw new Error(text);
      }
    }
    return (await r.json()) as ConfigWriteResponse;
  },
  models: () => getJson<ModelsPayload>("/api/models"),
  modelUse: (name: string, project = false) =>
    postJson<{ ok: true; target: string; reindexRequired: boolean; message: string }>(
      "/api/models/use",
      { name, project },
    ),
  modelDownload: (name: string) =>
    postJson<{ ok: true; name: string }>("/api/models/download", { name }),
  findUsages: (body: FindUsagesRequest) => postJson<FindUsagesPayload>("/api/find-usages", body),
  findLiteral: (body: { pattern: string; path?: string }) =>
    postJson<FindLiteralPayload>("/api/find-literal", body),
  index: (path?: string) =>
    postJson<{
      ok: true;
      summaries: Array<{
        projectId: string;
        name: string;
        indexed: number;
        skipped: number;
        failed: number;
        elapsedSeconds: number;
      }>;
    }>("/api/index", path !== undefined ? { path } : {}),
  refresh: () =>
    postJson<{
      ok: true;
      summaries: Array<{ projectId: string; name: string; pruned: number; reindexed: number }>;
    }>("/api/refresh", {}),
  resetIndex: () => postJson<{ ok: true; cleared: string[] }>("/api/reset/index", {}),
  resetProject: (path: string) =>
    postJson<{ ok: true; project: { id: string; name: string; root: string } }>(
      "/api/reset/project",
      { path },
    ),
  rebuild: (path?: string) =>
    postJson<{
      ok: true;
      accepted: Array<{ projectId: string; name: string }>;
      rejected?: Array<{ projectId: string; name: string; reason: string }>;
    }>("/api/rebuild", path !== undefined ? { path } : {}),
  projectDetail: (id: string) =>
    getJson<ProjectDetailPayload>(`/api/projects/${encodeURIComponent(id)}`),
  activateProject: (path: string) =>
    postJson<{
      ok: true;
      project: { id: string; name: string; root: string };
      indexed: number;
      skipped: number;
      failed: number;
    }>("/api/projects/activate", { path }),
  deactivateProject: (path: string) =>
    postJson<{ ok: true; project: { id: string; name: string; root: string } }>(
      "/api/projects/deactivate",
      { path },
    ),
  restart: () => postJson<{ ok: true; stopped: number; message: string }>("/api/restart", {}),
  stop: () => postJson<{ ok: true; stopped: number }>("/api/stop", {}),
  logs: () => getJson<McpLogsPayload>("/api/logs"),
  logsClear: () => postJson<{ ok: true }>("/api/logs/clear", {}),
  watchers: () => getJson<WatchersPayload>("/api/watchers"),
  watchPause: (projectId: string) =>
    postJson<{ ok: true; paused: string; state: string }>("/api/watch/pause", { projectId }),
  watchResume: (projectId: string) =>
    postJson<{ ok: true; resumed: string; state: string }>("/api/watch/resume", { projectId }),
  // Lifecycle (#596). wake / archive / restore reply 202 once accepted;
  // the outcome shows up as `lifecycle.lastResult` on the projects row.
  sleepProject: (path: string) =>
    postJson<{ ok: true; project: ProjectRef; result: LifecycleResultView }>(
      "/api/projects/sleep",
      { path },
    ),
  wakeProject: (path: string) => postJson<LifecycleAccepted>("/api/projects/wake", { path }),
  archiveProject: (path: string) => postJson<LifecycleAccepted>("/api/projects/archive", { path }),
  restoreProject: (path: string) => postJson<LifecycleAccepted>("/api/projects/restore", { path }),
  pinProject: (path: string, pinned: boolean) =>
    postJson<{ ok: true; project: ProjectRef; pinned: boolean }>("/api/projects/pin", {
      path,
      pinned,
    }),
  lifecycle: () => getJson<LifecyclePayload>("/api/lifecycle"),
  // #616: the cleanup panel (dashboard and /projects) and its bulk actions.
  lifecycleCleanup: () => getJson<CleanupPayload>("/api/lifecycle/cleanup"),
  bulkLifecycle: (body: LifecycleBulkRequest) =>
    postJson<LifecycleBulkResponse>("/api/projects/bulk", body),
  lifecyclePlan: () => postJson<{ plan: LifecyclePlanView }>("/api/lifecycle/plan", {}),
};

interface ProjectRef {
  readonly id: string;
  readonly name: string;
  readonly root: string;
}
