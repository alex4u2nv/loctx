/**
 * R1 / R10 (#589) at the process level: spawn the real stdio entry
 * (`src/server.ts`) as an agent would, with a preload that logs every module
 * it resolves. With a daemon in the lockfile the process must answer from
 * the daemon without loading LanceDB or the embedding stack and without
 * opening a StateStore. The `LOCTX_MCP_BRIDGE=0` run is the positive
 * control: the same detector must see LanceDB load and the store open.
 *
 * Hermetic: temp workspace, data and config dirs via LOCTX_* overrides;
 * the fake daemon is an in-process harness in this test.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./bridge-harness.js";
import { stubRuntime } from "./helpers/stub-runtime.js";

const SERVER = fileURLToPath(new URL("../src/server.ts", import.meta.url));
const RECORDER = fileURLToPath(new URL("./fixtures/record-imports.mjs", import.meta.url));
// The child runs from a temp cwd, so `--import tsx` must be a URL, not a
// bare specifier (root devDependency).
const TSX = pathToFileURL(
  join(dirname(createRequire(import.meta.url).resolve("tsx/package.json")), "dist/loader.mjs"),
).href;
const HEAVY = /@lancedb[+/]lancedb|@huggingface[+/]transformers|onnxruntime/;

let root: string;
let workspace: string;
let dataDir: string;
let configDir: string;
let importLog: string;
let harness: Harness | null = null;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "loctx-stdio-"));
  workspace = join(root, "ws");
  dataDir = join(root, "data");
  configDir = join(root, "cfg");
  importLog = join(root, "imports.log");
  for (const dir of [workspace, dataDir, configDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(configDir, "config.yaml"),
    `workspace_roots:\n  - ${workspace}\nreconciliation:\n  run_on_start: false\n`,
  );
});

afterEach(async () => {
  await harness?.stop();
  harness = null;
  rmSync(root, { recursive: true, force: true });
});

async function runSession(env: Record<string, string>): Promise<{
  texts: string[];
  imports: string[];
}> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", TSX, "--import", RECORDER, SERVER],
    cwd: workspace,
    stderr: "pipe",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: root,
      LOCTX_DATA_DIR: dataDir,
      LOCTX_CONFIG_DIR: configDir,
      LOCTX_EMBEDDING_PROVIDER: "fake",
      LOCTX_TEST_IMPORT_LOG: importLog,
      ...env,
    },
  });
  const client = new Client({ name: "stdio-process-test", version: "test" }, { capabilities: {} });
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toContain("search_workspace");
    const texts: string[] = [];
    for (const [name, args] of [
      ["search_workspace", { query: "hello" }],
      ["workspace_status", {}],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, JSON.stringify(result)).toBeFalsy();
      texts.push((result.content as Array<{ text: string }>)[0]?.text ?? "");
    }
    return { texts, imports: readFileSync(importLog, "utf8").split("\n") };
  } finally {
    await client.close();
  }
}

describe("stdio process (#589)", () => {
  it("bridges to the daemon without loading LanceDB / transformers or opening a StateStore", async () => {
    harness = await startHarness({ runtime: stubRuntime(), dataDir });
    const { texts, imports } = await runSession({});

    // Answered by the daemon: the stub's canned search hit.
    expect(JSON.parse(texts[0] ?? "{}").results[0].relPath).toBe("src/x.ts");
    expect(harness.toolCalls().map((c) => c.name)).toEqual([
      "search_workspace",
      "workspace_status",
    ]);
    // The detector saw the process load its own code…
    expect(imports.some((url) => url.includes("/src/backend.ts"))).toBe(true);
    // …and nothing heavy, and no store on disk.
    expect(imports.filter((url) => HEAVY.test(url))).toEqual([]);
    expect(existsSync(join(dataDir, "state.sqlite3"))).toBe(false);
    // loadConfig creates the vectors dir; nothing may be written into it.
    const vectors = join(dataDir, "vectors");
    expect(existsSync(vectors) ? readdirSync(vectors) : []).toEqual([]);
    expect(harness.gets()).toBe(0);
  }, 60_000);

  it("LOCTX_MCP_BRIDGE=0 builds a local runtime (positive control for the detector)", async () => {
    harness = await startHarness({ runtime: stubRuntime(), dataDir });
    const { imports } = await runSession({ LOCTX_MCP_BRIDGE: "0" });

    expect(harness.toolCalls()).toHaveLength(0);
    expect(imports.some((url) => /@lancedb[+/]lancedb/.test(url))).toBe(true);
    expect(existsSync(join(dataDir, "state.sqlite3"))).toBe(true);
  }, 60_000);
});
