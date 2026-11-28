/**
 * Analyzer batching through the real runtime (#591).
 *
 * `execFileBackground` is replaced by fake lizard / semgrep / ast-grep
 * binaries that answer from the recorded fixtures (relocated to the
 * test project) and count their launches. Tool availability is pinned
 * with `ToolProbeCache.seed`, so nothing real is spawned.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_QUALITY_THRESHOLDS } from "../../src/analyzers/quality.js";
import type { AnalyzerConfig } from "../../src/config.js";
import { buildRuntime } from "../../src/container.js";
import { projectId } from "../../src/models.js";
import {
  FIXTURE_FILES,
  RECORDED_ROOT,
  type RecordedTool,
  recordedSingle,
  writeFixtureSources,
} from "../helpers/analyzer-fixtures.js";
import { makeTestConfig } from "../helpers/config.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

const LIZARD = "loctx-test-fake-lizard";
const SEMGREP = "loctx-test-fake-semgrep";
const AST_GREP = "loctx-test-fake-ast-grep";

const fake = vi.hoisted(() => ({
  /** argv of every fake launch, by command. */
  launches: new Map<string, string[][]>(),
  /** Project root the recordings are relocated to. */
  root: "",
  /** Lizard CSV for one target; default answers from the recordings. */
  lizardRows: null as ((target: string) => string) | null,
  /** Set below once the module body has run; the mock calls it per launch. */
  answer: (_command: string, _args: string[]): string => {
    throw new Error("fake tools not initialised");
  },
}));

vi.mock("../../src/proc.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/proc.js")>();
  return {
    ...actual,
    execFileBackground: async (command: string, args: ReadonlyArray<string>) => {
      fake.launches.set(command, [...(fake.launches.get(command) ?? []), [...args]]);
      return { stdout: fake.answer(command, [...args]), stderr: "" };
    },
  };
});

/** Targets are the absolute paths under the project root; flags and configs are not. */
function targetsOf(args: ReadonlyArray<string>): string[] {
  return args.filter((a) => a.startsWith(`${fake.root}/`));
}

/** The recorded single-file stdout for a fixture target, relocated; null for other files. */
function recording(tool: RecordedTool, target: string): string | null {
  const name = basename(target);
  if (!(FIXTURE_FILES as ReadonlyArray<string>).includes(name)) return null;
  return recordedSingle(tool, name).replaceAll(RECORDED_ROOT, fake.root);
}

/**
 * Fake tools: a multi-target run answers with what the real tool does,
 * the per-target outputs merged into one stdout (lizard rows
 * concatenated, semgrep `results` and ast-grep matches joined).
 */
fake.answer = (command, args): string => {
  const targets = targetsOf(args);
  if (command === LIZARD) {
    return targets.map((t) => fake.lizardRows?.(t) ?? recording("lizard", t) ?? "").join("");
  }
  if (command === SEMGREP) {
    const results = targets.flatMap((t) => {
      const rec = recording("semgrep", t);
      return rec === null ? [] : (JSON.parse(rec) as { results: unknown[] }).results;
    });
    return JSON.stringify({ version: "1.167.0", results, errors: [] });
  }
  if (command === AST_GREP) {
    const matches = targets.flatMap((t) => {
      const rec = recording("astgrep", t);
      return rec === null ? [] : (JSON.parse(rec) as Array<{ severity?: string }>);
    });
    const stdout = JSON.stringify(matches);
    // Like the real binary: exit 1, full JSON on stdout, when any match
    // is error-level (`with space.ts` has one).
    if (matches.some((m) => m.severity === "error")) {
      throw Object.assign(new Error("Command failed with exit code 1"), {
        code: 1,
        signal: null,
        stdout,
        stderr: "Error: 1 error(s) found in code.",
      });
    }
    return stdout;
  }
  throw new Error(`unexpected command ${command}`);
};

let tmp: string;
let savedData: string | undefined;
let savedCfg: string | undefined;

beforeEach(() => {
  tmp = mkTmpDir("loctx-batching-");
  savedData = process.env["LOCTX_DATA_DIR"];
  savedCfg = process.env["LOCTX_CONFIG_DIR"];
  process.env["LOCTX_DATA_DIR"] = join(tmp, "data");
  process.env["LOCTX_CONFIG_DIR"] = join(tmp, "cfg");
  fake.launches.clear();
  fake.lizardRows = null;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  if (savedData === undefined) delete process.env["LOCTX_DATA_DIR"];
  else process.env["LOCTX_DATA_DIR"] = savedData;
  if (savedCfg === undefined) delete process.env["LOCTX_CONFIG_DIR"];
  else process.env["LOCTX_CONFIG_DIR"] = savedCfg;
  vi.restoreAllMocks();
  rmTmpDir(tmp);
});

/** External analyzers on (fake commands), pure-JS ones off unless asked. */
function analyzers(opts: {
  readonly batchSize: number;
  readonly external?: ReadonlyArray<"lizard" | "semgrep" | "ast-grep">;
  readonly quality?: boolean;
}): AnalyzerConfig {
  const on = new Set(opts.external ?? ["lizard", "semgrep", "ast-grep"]);
  return Object.freeze({
    backgroundEnabled: true,
    concurrency: 2,
    perTaskTimeoutMs: 5_000,
    batchSize: opts.batchSize,
    lizard: Object.freeze({ enabled: on.has("lizard"), command: LIZARD }),
    duplicates: Object.freeze({
      enabled: false,
      windowSize: 50,
      minUniqueTokens: 15,
      winnow: 25,
      semantic: false,
      semanticThreshold: 92,
      semanticMaxChunks: 3000,
    }),
    semgrep: Object.freeze({
      enabled: on.has("semgrep"),
      command: SEMGREP,
      ruleDirs: Object.freeze(["/rules/semgrep"]),
      registryConfig: "",
      bundledRules: false,
      maxFindingsPerFile: 50,
    }),
    astGrep: Object.freeze({
      enabled: on.has("ast-grep"),
      command: AST_GREP,
      ruleDirs: Object.freeze(["/rules/ast-grep"]),
      registryConfig: "",
      bundledRules: false,
      maxFindingsPerFile: 50,
    }),
    definitions: Object.freeze({
      enabled: false,
      okfDefault: false,
      globs: Object.freeze<string[]>([]),
      schemas: Object.freeze<string[]>([]),
      requireFrontmatter: false,
      checkLinks: false,
      maxFindingsPerFile: 50,
    }),
    quality: Object.freeze({
      enabled: opts.quality === true,
      ...DEFAULT_QUALITY_THRESHOLDS,
      maxFindingsPerFile: 50,
      markdownRules: false,
      docDriftFloor: 35,
    }),
  });
}

function makeProject(root: string, extra: ReadonlyArray<string> = []): void {
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFixtureSources(root);
  for (const rel of extra) {
    writeFileSync(join(root, rel), `export const value = ${JSON.stringify(rel)};\n`);
  }
}

const EXTERNAL = [
  ["lizard", LIZARD],
  ["semgrep", SEMGREP],
  ["ast-grep", AST_GREP],
] as const;

interface Snapshot {
  readonly rows: ReadonlyArray<string>;
  readonly launches: ReadonlyMap<string, number>;
}

/**
 * Index `root` with the tools unavailable, then "install" them and run
 * the startup-style backfill. Returns every file_enrichments row as
 * `relPath analyzer status payload` plus the launch count per tool.
 */
async function backfill(
  root: string,
  dataDir: string,
  analyzerConfig: AnalyzerConfig,
  relPaths: ReadonlyArray<string>,
): Promise<Snapshot> {
  fake.root = root;
  fake.launches.clear();
  const runtime = await buildRuntime(makeTestConfig(root, dataDir, { analyzers: analyzerConfig }));
  try {
    const project = Object.freeze({ id: projectId("batch-1"), name: "batch", root });
    const summary = await runtime.indexer.indexProject(project);
    expect(summary.indexed).toBe(relPaths.length);
    await runtime.enrichments.drainAll();
    expect(fake.launches.size).toBe(0);
    for (const [, command] of EXTERNAL) runtime.tools.seed(command, true);
    await runtime.backfillAnalyzers(undefined, { background: true });
    await runtime.enrichments.drainAll();
    const rows = relPaths.flatMap((rel) => {
      const file = runtime.state.getFile(project.id, rel);
      if (file === null) throw new Error(`${rel} was not indexed`);
      return ["lizard", "semgrep", "ast-grep", "quality"].flatMap((analyzer) => {
        const row = runtime.state.getFileEnrichment(file.fileId, analyzer);
        return row === null
          ? []
          : [`${rel} ${analyzer} v${row.analyzerVersion} ${row.status} ${row.payloadJson ?? ""}`];
      });
    });
    const launches = new Map([...fake.launches].map(([cmd, calls]) => [cmd, calls.length]));
    return { rows, launches };
  } finally {
    await runtime.close();
  }
}

describe("analyzer batching end-to-end (#591)", () => {
  it("batch_size 50 stores exactly the rows batch_size 1 does (R2)", async () => {
    const root = join(tmp, "proj");
    const extra = ["src/plain.ts", "src/notes.md"];
    makeProject(root, extra);
    const relPaths = [...FIXTURE_FILES.map((f) => `src/${f}`), ...extra].sort();

    const single = await backfill(root, join(tmp, "data-1"), analyzers({ batchSize: 1 }), relPaths);
    const batched = await backfill(
      root,
      join(tmp, "data-50"),
      analyzers({ batchSize: 50 }),
      relPaths,
    );

    expect(single.rows).toHaveLength(relPaths.length * 3);
    expect(batched.rows).toEqual(single.rows);
    // The recordings carry real findings, so equality is not vacuous.
    expect(single.rows.join("\n")).toContain("rules.no-eval");
    expect(single.rows.join("\n")).toContain("loctx-no-debugger-ts");
    expect(single.rows.join("\n")).toContain('"name":"classify"');
    expect(single.rows.every((r) => r.includes(" complete "))).toBe(true);
    // `with space.ts` has an error-level ast-grep match, so its runs exit
    // 1: the row is still complete with the finding, and the batch did
    // not fall back per file (one ast-grep launch below).
    const spaceRow = batched.rows.find((r) => r.startsWith("src/with space.ts ast-grep "));
    expect(spaceRow).toContain(" complete ");
    expect(spaceRow).toContain('"severity":"error"');
    // batch_size 1 is one process per file (R10); 50 is one per tool.
    for (const [, command] of EXTERNAL) {
      expect(single.launches.get(command)).toBe(relPaths.length);
      expect(batched.launches.get(command)).toBe(1);
    }
  });

  it("a 120-file backfill launches ceil(120 / 50) = 3 processes per external analyzer (R1)", async () => {
    const root = join(tmp, "proj");
    const extra = Array.from({ length: 117 }, (_, i) => `src/gen-${String(i).padStart(3, "0")}.ts`);
    makeProject(root, extra);
    const relPaths = [...FIXTURE_FILES.map((f) => `src/${f}`), ...extra];
    expect(relPaths).toHaveLength(120);

    const { rows, launches } = await backfill(
      root,
      join(tmp, "data"),
      analyzers({ batchSize: 50 }),
      relPaths,
    );
    expect(rows).toHaveLength(360);
    for (const [, command] of EXTERNAL) {
      expect(launches.get(command)).toBe(3);
      const sizes = (fake.launches.get(command) ?? []).map((args) => targetsOf(args).length);
      expect(sizes.sort((a, b) => b - a)).toEqual([50, 50, 20]);
    }
  });

  it("re-runs quality per file after each batched lizard row lands (#522)", async () => {
    const root = join(tmp, "proj");
    const extra = ["src/one.ts", "src/two.ts", "src/three.ts"];
    makeProject(root, extra);
    const relPaths = [...FIXTURE_FILES.map((f) => `src/${f}`), ...extra];
    // Every file gets one 9-parameter function from lizard: only lizard
    // data can produce a long-params finding naming `wide`.
    fake.lizardRows = (t) =>
      `2,1,8,9,2,"wide@1-2@${t}","${t}","wide","wide ( a , b , c , d , e , f , g , h , i )",1,2\n`;
    fake.root = root;
    const runtime = await buildRuntime(
      makeTestConfig(root, join(tmp, "data"), {
        analyzers: analyzers({ batchSize: 50, external: ["lizard"], quality: true }),
      }),
    );
    try {
      const project = Object.freeze({ id: projectId("batch-1"), name: "batch", root });
      await runtime.indexer.indexProject(project);
      await runtime.enrichments.drainAll();
      const files = relPaths.map((rel) => {
        const file = runtime.state.getFile(project.id, rel);
        if (file === null) throw new Error(`${rel} was not indexed`);
        return file;
      });
      // Degraded pass: quality ran without lizard data.
      for (const f of files) {
        expect(
          runtime.state.getFileEnrichment(f.fileId, "quality")?.payloadJson ?? "",
        ).not.toContain("wide");
      }

      runtime.tools.seed(LIZARD, true);
      await runtime.backfillAnalyzers(["lizard"]);
      await runtime.enrichments.drainAll();

      expect(fake.launches.get(LIZARD)).toHaveLength(1);
      for (const f of files) {
        const lizard = runtime.state.getFileEnrichment(f.fileId, "lizard");
        const quality = runtime.state.getFileEnrichment(f.fileId, "quality");
        expect(lizard?.status).toBe("complete");
        expect(quality?.payloadJson ?? "").toContain("quality/long-params");
        expect(quality?.payloadJson ?? "").toContain("wide");
        expect((quality?.completedAt ?? "") >= (lizard?.completedAt ?? "~")).toBe(true);
      }
    } finally {
      await runtime.close();
    }
  });
});
