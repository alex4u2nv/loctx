/**
 * Batch runners against the real tools (#591). Opt-in: set
 * LOCTX_TEST_TOOLS_DIR to a directory laid out like loctx's managed
 * installs (`venv/bin/lizard`, `venv/bin/semgrep`, `bin/ast-grep`).
 * Without it every suite here skips, and so does each tool missing from
 * that directory. Tests never look in the real loctx data directory.
 * Each check runs the batch runner over the fixture sources and
 * compares every file's payload with the single-file runner's, byte for
 * byte. Only local rules are used.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAstGrep, runAstGrepBatch } from "../../src/analyzers/ast-grep.js";
import { runLizard, runLizardBatch } from "../../src/analyzers/lizard.js";
import type { BatchOutcome } from "../../src/analyzers/queue.js";
import { runSemgrep, runSemgrepBatch } from "../../src/analyzers/semgrep.js";
import { SEMGREP_RULE_FILE, writeFixtureSources } from "../helpers/analyzer-fixtures.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

const toolsDir = process.env["LOCTX_TEST_TOOLS_DIR"] ?? "";
/** A tool's path under LOCTX_TEST_TOOLS_DIR, or null when unset or absent. */
function tool(...parts: string[]): string | null {
  if (toolsDir === "") return null;
  const path = join(toolsDir, ...parts);
  return existsSync(path) ? path : null;
}
const LIZARD = tool("venv", "bin", "lizard") ?? "";
const SEMGREP = tool("venv", "bin", "semgrep") ?? "";
const AST_GREP = tool("bin", "ast-grep") ?? "";
const BUNDLED_AST_GREP_RULES = fileURLToPath(new URL("../../src/rules/ast-grep", import.meta.url));

let root: string;
let targets: string[];
const savedEnv = {
  check: process.env["SEMGREP_ENABLE_VERSION_CHECK"],
  metrics: process.env["SEMGREP_SEND_METRICS"],
};

beforeAll(() => {
  // Keep semgrep fully offline: no version check, no metrics.
  process.env["SEMGREP_ENABLE_VERSION_CHECK"] = "0";
  process.env["SEMGREP_SEND_METRICS"] = "off";
  root = mkTmpDir("loctx-real-tools-");
  targets = writeFixtureSources(root);
});
afterAll(() => {
  for (const [name, value] of [
    ["SEMGREP_ENABLE_VERSION_CHECK", savedEnv.check],
    ["SEMGREP_SEND_METRICS", savedEnv.metrics],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmTmpDir(root);
});

function payloadJson(outcome: BatchOutcome | undefined): string {
  if (outcome === undefined || !outcome.ok) throw new Error(`not ok: ${JSON.stringify(outcome)}`);
  return JSON.stringify(outcome.payload);
}

describe.skipIf(LIZARD === "")("lizard batch vs single (real binary)", () => {
  it("gives every file the single-file payload", async () => {
    const batch = await runLizardBatch(LIZARD, targets, { timeoutMs: 60_000 });
    for (const t of targets) {
      const single = await runLizard(LIZARD, t);
      expect(single.functions.length).toBeGreaterThan(0);
      expect(payloadJson(batch.get(t))).toBe(JSON.stringify(single));
    }
  }, 60_000);
});

describe.skipIf(SEMGREP === "")("semgrep batch vs single (real binary)", () => {
  const opts = {
    command: SEMGREP,
    ruleDirs: [SEMGREP_RULE_FILE],
    registryConfig: "",
    maxFindingsPerFile: 50,
  };

  it("gives every file the single-file payload", async () => {
    const batch = await runSemgrepBatch(targets, { ...opts, timeoutMs: 120_000 });
    let findings = 0;
    for (const t of targets) {
      const single = await runSemgrep(t, { ...opts, timeoutMs: 60_000 });
      expect(payloadJson(batch.get(t))).toBe(JSON.stringify(single));
      findings += single.findings.length;
    }
    expect(findings).toBe(2);
  }, 180_000);

  it("drops a deleted target instead of failing the run", async () => {
    const missing = join(root, "src", "gone.ts");
    const batch = await runSemgrepBatch([targets[0] ?? "", missing], {
      ...opts,
      timeoutMs: 60_000,
    });
    expect(batch.get(missing)?.ok).toBe(false);
    expect(batch.get(targets[0] ?? "")?.ok).toBe(true);
  }, 60_000);
});

describe.skipIf(AST_GREP === "")("ast-grep batch vs single (real binary)", () => {
  const opts = { command: AST_GREP, ruleDirs: [BUNDLED_AST_GREP_RULES], maxFindingsPerFile: 50 };

  it("gives every file the single-file payload, error-level matches included", async () => {
    const batch = await runAstGrepBatch(targets, { ...opts, timeoutMs: 60_000 });
    let findings = 0;
    for (const t of targets) {
      const single = await runAstGrep(t, opts);
      expect(payloadJson(batch.get(t))).toBe(JSON.stringify(single));
      findings += single.findings.length;
    }
    expect(findings).toBe(3);
  }, 60_000);

  it("reads an exit-1 error-level scan as success (#591)", async () => {
    // `with space.ts` trips the bundled error-severity no-focused-test
    // rule, which makes ast-grep exit 1 with the full JSON on stdout.
    const space = targets.find((t) => t.endsWith("with space.ts")) ?? "";
    const single = await runAstGrep(space, opts);
    expect(single.findings.map((f) => f.severity).sort()).toEqual(["error", "warning"]);
  }, 60_000);

  it("still fails on a broken rule file", async () => {
    const badRules = join(root, "bad-rules");
    mkdirSync(badRules, { recursive: true });
    writeFileSync(join(badRules, "bad.yml"), "id: bad\nlanguage: TypeScript\nrule:\n  patern: [\n");
    const bad = { ...opts, ruleDirs: [badRules] };
    await expect(runAstGrep(targets[0] ?? "", bad)).rejects.toThrow();
    await expect(runAstGrepBatch(targets, { ...bad, timeoutMs: 60_000 })).rejects.toThrow();
  }, 60_000);
});
