/**
 * Batch runners for lizard, semgrep and ast-grep (#591), against
 * recorded tool output. `proc.js` is mocked: each test hands the runner
 * the stdout a real run produced and records the argv it spawned with.
 *
 * The fixture sources are copied into a temp dir (semgrep's runner
 * checks that targets exist), and the recordings' `/work/fixture` root
 * is rewritten to that dir.
 */

import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAstGrepJson, runAstGrep, runAstGrepBatch } from "../../src/analyzers/ast-grep.js";
import { parseLizardCsv, runLizardBatch } from "../../src/analyzers/lizard.js";
import type { BatchOutcome } from "../../src/analyzers/queue.js";
import { parseSemgrepJson, runSemgrepBatch } from "../../src/analyzers/semgrep.js";
import {
  FIXTURE_FILES,
  RECORDED_ROOT,
  type RecordedTool,
  recordedBatch,
  recordedSingle,
  writeFixtureSources,
} from "../helpers/analyzer-fixtures.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

const proc = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string[]; options: Record<string, unknown> }>,
  respond: (() => Promise.resolve({ stdout: "", stderr: "" })) as (
    args: string[],
  ) => Promise<{ stdout: string; stderr: string }>,
}));

vi.mock("../../src/proc.js", () => ({
  execFileAsync: vi.fn(),
  execFileBackground: vi.fn(
    (command: string, args: ReadonlyArray<string>, options: Record<string, unknown>) => {
      proc.calls.push({ command, args: [...args], options });
      return proc.respond([...args]);
    },
  ),
}));

let root: string;
let targets: string[];

beforeEach(() => {
  root = mkTmpDir("loctx-batch-runners-");
  targets = writeFixtureSources(root);
  proc.calls.length = 0;
});
afterEach(() => {
  rmTmpDir(root);
  vi.restoreAllMocks();
});

/** A recording with its root rewritten to this test's temp dir. */
function relocated(stdout: string): string {
  return stdout.replaceAll(RECORDED_ROOT, root);
}

function stdoutOf(tool: RecordedTool): void {
  const out = relocated(recordedBatch(tool));
  proc.respond = async () => ({ stdout: out, stderr: "" });
}

function exitWith(code: number, stdout = "", signal: string | null = null): void {
  proc.respond = async () => {
    throw Object.assign(new Error(`Command failed with exit code ${code}`), {
      code,
      signal,
      stdout,
      stderr: "",
    });
  };
}

function okPayload(outcome: BatchOutcome | undefined): unknown {
  if (outcome === undefined || !outcome.ok) throw new Error(`expected ok, got ${String(outcome)}`);
  return outcome.payload;
}

const SEMGREP_OPTS = {
  command: "semgrep",
  ruleDirs: ["/rules/semgrep"],
  registryConfig: "",
  maxFindingsPerFile: 50,
  timeoutMs: 12_000,
};
const AST_GREP_OPTS = {
  command: "ast-grep",
  ruleDirs: ["/rules/ast-grep"],
  maxFindingsPerFile: 50,
  timeoutMs: 12_000,
};

describe("runLizardBatch", () => {
  it("passes every target to one process and splits rows per file", async () => {
    stdoutOf("lizard");
    const signal = new AbortController().signal;
    const out = await runLizardBatch("lizard", targets, { timeoutMs: 12_000 }, signal);
    expect(proc.calls).toHaveLength(1);
    expect(proc.calls[0]?.args).toEqual(["--csv", ...targets]);
    expect(proc.calls[0]?.options).toMatchObject({ timeout: 12_000, signal });
    FIXTURE_FILES.forEach((name, i) => {
      const target = targets[i] ?? "";
      const single = parseLizardCsv(target, relocated(recordedSingle("lizard", name)));
      expect(JSON.stringify(okPayload(out.get(target)))).toBe(JSON.stringify(single));
    });
  });

  it("rejects on a non-zero exit", async () => {
    exitWith(1);
    await expect(runLizardBatch("lizard", targets, { timeoutMs: 1_000 })).rejects.toThrow(
      /exit code 1/,
    );
  });
});

describe("runSemgrepBatch", () => {
  it("passes every target to one process and splits results per file", async () => {
    stdoutOf("semgrep");
    const out = await runSemgrepBatch(targets, SEMGREP_OPTS);
    expect(proc.calls).toHaveLength(1);
    expect(proc.calls[0]?.args).toEqual([
      "--json",
      "--quiet",
      "--metrics=off",
      "--config",
      "/rules/semgrep",
      ...targets,
    ]);
    expect(proc.calls[0]?.options).toMatchObject({ timeout: 12_000 });
    FIXTURE_FILES.forEach((name, i) => {
      const single = parseSemgrepJson(relocated(recordedSingle("semgrep", name)), 50);
      expect(JSON.stringify(okPayload(out.get(targets[i] ?? "")))).toBe(JSON.stringify(single));
    });
  });

  it("omits a deleted target from argv and reports it failed (R8)", async () => {
    stdoutOf("semgrep");
    const [alpha, space, comma] = targets;
    rmSync(space ?? "");
    const out = await runSemgrepBatch(targets, SEMGREP_OPTS);
    expect(proc.calls[0]?.args.slice(-2)).toEqual([alpha, comma]);
    expect(proc.calls[0]?.args).not.toContain(space);
    expect(out.get(space ?? "")).toEqual({
      ok: false,
      error: `file no longer exists: ${space}`,
    });
    expect(out.get(alpha ?? "")?.ok).toBe(true);
    expect(out.get(comma ?? "")?.ok).toBe(true);
  });

  it("does not spawn when every target is gone", async () => {
    for (const t of targets) rmSync(t);
    const out = await runSemgrepBatch(targets, SEMGREP_OPTS);
    expect(proc.calls).toHaveLength(0);
    expect([...out.values()].every((o) => !o.ok)).toBe(true);
  });

  it("returns empty results without spawning when no config is set", async () => {
    const out = await runSemgrepBatch(targets, { ...SEMGREP_OPTS, ruleDirs: [] });
    expect(proc.calls).toHaveLength(0);
    for (const t of targets) {
      expect(okPayload(out.get(t))).toEqual({ analyzer: "semgrep", toolVersion: "", findings: [] });
    }
  });

  it("falls back to the registry config when no rule dirs are set", async () => {
    stdoutOf("semgrep");
    await runSemgrepBatch(targets, { ...SEMGREP_OPTS, ruleDirs: [], registryConfig: "p/x" });
    expect(proc.calls[0]?.args.slice(3, 5)).toEqual(["--config", "p/x"]);
  });

  it("rejects on a non-zero exit", async () => {
    exitWith(2);
    await expect(runSemgrepBatch(targets, SEMGREP_OPTS)).rejects.toThrow(/exit code 2/);
  });

  it("rejects on malformed stdout instead of reading it as zero findings", async () => {
    proc.respond = async () => ({ stdout: "not json", stderr: "" });
    await expect(runSemgrepBatch(targets, SEMGREP_OPTS)).rejects.toThrow(SyntaxError);
  });

  it("drops results for paths outside the target set", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    stdoutOf("semgrep");
    const [alpha] = targets;
    const out = await runSemgrepBatch([alpha ?? ""], SEMGREP_OPTS);
    expect([...out.keys()]).toEqual([alpha]);
    const payload = okPayload(out.get(alpha ?? "")) as { findings: unknown[] };
    expect(payload.findings).toHaveLength(1);
    expect(console.error).toHaveBeenCalledTimes(1);
  });
});

describe("runAstGrepBatch", () => {
  it("passes every target to one process and splits matches per file", async () => {
    stdoutOf("astgrep");
    const out = await runAstGrepBatch(targets, AST_GREP_OPTS);
    expect(proc.calls).toHaveLength(1);
    const args = proc.calls[0]?.args ?? [];
    expect(args.slice(0, 3)).toEqual(["scan", "--json", "--config"]);
    expect(args.slice(4)).toEqual(targets);
    FIXTURE_FILES.forEach((name, i) => {
      const single = parseAstGrepJson(relocated(recordedSingle("astgrep", name)), 50);
      expect(JSON.stringify(okPayload(out.get(targets[i] ?? "")))).toBe(JSON.stringify(single));
    });
  });

  it("returns empty results without spawning when no rule dirs are set", async () => {
    const out = await runAstGrepBatch(targets, { ...AST_GREP_OPTS, ruleDirs: [] });
    expect(proc.calls).toHaveLength(0);
    for (const t of targets) {
      expect(okPayload(out.get(t))).toEqual({
        analyzer: "ast-grep",
        toolVersion: "",
        findings: [],
      });
    }
  });

  it("rejects on a non-zero exit", async () => {
    exitWith(1);
    await expect(runAstGrepBatch(targets, AST_GREP_OPTS)).rejects.toThrow(/exit code 1/);
  });

  it("rejects on malformed stdout", async () => {
    proc.respond = async () => ({ stdout: "[{", stderr: "" });
    await expect(runAstGrepBatch(targets, AST_GREP_OPTS)).rejects.toThrow(SyntaxError);
  });

  it("drops matches for paths outside the target set", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    stdoutOf("astgrep");
    const out = await runAstGrepBatch([join(root, "src", "alpha.ts")], AST_GREP_OPTS);
    expect(out.size).toBe(1);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  describe("exit 1 with error-level matches (ast-grep's 'found error level diagnostics')", () => {
    // Recorded: `with space.ts` trips the bundled error-severity
    // no-focused-test rule, so the real ast-grep exited 1 for both the
    // single-file run and the batch run, with full JSON on stdout.
    const spaceStdout = () => relocated(recordedSingle("astgrep", "with space.ts"));

    it("the single-file runner reads it as a successful scan", async () => {
      exitWith(1, spaceStdout());
      const space = targets[1] ?? "";
      const out = await runAstGrep(space, AST_GREP_OPTS);
      expect(JSON.stringify(out)).toBe(JSON.stringify(parseAstGrepJson(spaceStdout(), 50)));
      expect(out.findings.map((f) => f.severity).sort()).toEqual(["error", "warning"]);
    });

    it("the batch runner reads it as success for every file", async () => {
      exitWith(1, relocated(recordedBatch("astgrep")));
      const out = await runAstGrepBatch(targets, AST_GREP_OPTS);
      expect(proc.calls).toHaveLength(1);
      expect([...out.values()].every((o) => o.ok)).toBe(true);
      FIXTURE_FILES.forEach((name, i) => {
        const single = parseAstGrepJson(relocated(recordedSingle("astgrep", name)), 50);
        expect(JSON.stringify(okPayload(out.get(targets[i] ?? "")))).toBe(JSON.stringify(single));
      });
    });

    it.each([
      ["exit 1 with empty stdout", 1, "", null],
      ["exit 1 with non-JSON stdout", 1, "Error: Cannot parse rule", null],
      ["exit 1 with only warning-level matches", 1, "WARNINGS", null],
      ["exit 1 from a killed process", 1, "SPACE", "SIGTERM"],
      ["another exit code (8: unparseable rule)", 8, "SPACE", null],
      ["another exit code (6: unreadable config)", 6, "", null],
    ])("%s still fails", async (_label, code, stdout, signal) => {
      const body =
        stdout === "SPACE"
          ? spaceStdout()
          : stdout === "WARNINGS"
            ? relocated(recordedSingle("astgrep", "alpha.ts"))
            : stdout;
      exitWith(code, body, signal);
      await expect(runAstGrep(targets[0] ?? "", AST_GREP_OPTS)).rejects.toThrow(/exit code/);
      await expect(runAstGrepBatch(targets, AST_GREP_OPTS)).rejects.toThrow(/exit code/);
    });
  });
});
