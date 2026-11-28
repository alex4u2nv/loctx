/**
 * Batch runners against the real tools (#591), when installed.
 *
 * Looks for loctx's managed installs (`<dataDir>/tools`, or
 * LOCTX_TEST_TOOLS_DIR) and skips each tool that is absent, so CI
 * without the binaries stays green. Each check runs the batch runner
 * over the fixture sources and compares every file's payload with the
 * single-file runner's, byte for byte. Only local rules are used.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAstGrep, runAstGrepBatch } from "../../src/analyzers/ast-grep.js";
import { runLizard, runLizardBatch } from "../../src/analyzers/lizard.js";
import type { BatchOutcome } from "../../src/analyzers/queue.js";
import { runSemgrep, runSemgrepBatch } from "../../src/analyzers/semgrep.js";
import { defaultPaths } from "../../src/paths.js";
import { SEMGREP_RULE_FILE, writeFixtureSources } from "../helpers/analyzer-fixtures.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

const toolsDir = process.env["LOCTX_TEST_TOOLS_DIR"] ?? join(defaultPaths().dataDir, "tools");
const LIZARD = join(toolsDir, "venv", "bin", "lizard");
const SEMGREP = join(toolsDir, "venv", "bin", "semgrep");
const AST_GREP = join(toolsDir, "bin", "ast-grep");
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

describe.skipIf(!existsSync(LIZARD))("lizard batch vs single (real binary)", () => {
  it("gives every file the single-file payload", async () => {
    const batch = await runLizardBatch(LIZARD, targets, { timeoutMs: 60_000 });
    for (const t of targets) {
      const single = await runLizard(LIZARD, t);
      expect(single.functions.length).toBeGreaterThan(0);
      expect(payloadJson(batch.get(t))).toBe(JSON.stringify(single));
    }
  }, 60_000);
});

describe.skipIf(!existsSync(SEMGREP))("semgrep batch vs single (real binary)", () => {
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

describe.skipIf(!existsSync(AST_GREP))("ast-grep batch vs single (real binary)", () => {
  const opts = { command: AST_GREP, ruleDirs: [BUNDLED_AST_GREP_RULES], maxFindingsPerFile: 50 };

  it("gives every file the single-file payload when no match is error-level", async () => {
    // alpha.ts and with,comma.ts only trip warning-level rules.
    const subset = targets.filter((t) => !t.endsWith("with space.ts"));
    const batch = await runAstGrepBatch(subset, { ...opts, timeoutMs: 60_000 });
    for (const t of subset) {
      const single = await runAstGrep(t, opts);
      expect(payloadJson(batch.get(t))).toBe(JSON.stringify(single));
    }
  }, 60_000);

  it("an error-level match fails the batch exactly as it fails that file's single run", async () => {
    // ast-grep exits 1 when it reports an error-severity match (the
    // bundled no-focused-test rule in `with space.ts`). The single-file
    // runner already fails that file; the batch rejects too, and the
    // queue's per-file fallback then reproduces the single-file rows.
    const space = targets.find((t) => t.endsWith("with space.ts")) ?? "";
    await expect(runAstGrep(space, opts)).rejects.toThrow();
    await expect(runAstGrepBatch(targets, { ...opts, timeoutMs: 60_000 })).rejects.toThrow();
  }, 60_000);
});
