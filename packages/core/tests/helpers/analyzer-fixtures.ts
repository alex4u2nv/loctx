/**
 * Recorded external-analyzer output (#591). See
 * tests/fixtures/analyzers/README.md for how the files were produced.
 */

import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const FIXTURE_DIR = fileURLToPath(new URL("../fixtures/analyzers/", import.meta.url));

/** The root the recordings were rewritten to. */
export const RECORDED_ROOT = "/work/fixture";

/** Fixture source names, including a path with a space and one with a comma. */
export const FIXTURE_FILES = ["alpha.ts", "with space.ts", "with,comma.ts"] as const;

/** Absolute targets as the recordings name them. */
export const RECORDED_TARGETS: ReadonlyArray<string> = FIXTURE_FILES.map(
  (f) => `${RECORDED_ROOT}/src/${f}`,
);

export type RecordedTool = "lizard" | "semgrep" | "astgrep";

/** Recorded stdout of the batch run over all three files. */
export function recordedBatch(tool: RecordedTool): string {
  return readFileSync(join(FIXTURE_DIR, `${tool}-batch.stdout`), "utf8");
}

/** Recorded stdout of the single-file run over `file` (a FIXTURE_FILES entry). */
export function recordedSingle(tool: RecordedTool, file: string): string {
  return readFileSync(join(FIXTURE_DIR, `${tool}-${file.replace(/\.ts$/, "")}.stdout`), "utf8");
}

/** Copy the fixture sources into `<root>/src/` under their real names; returns the paths. */
export function writeFixtureSources(root: string): string[] {
  mkdirSync(join(root, "src"), { recursive: true });
  return FIXTURE_FILES.map((f) => {
    const dest = join(root, "src", f);
    copyFileSync(join(FIXTURE_DIR, "src", `${f}.txt`), dest);
    return dest;
  });
}

/** The local semgrep rule the recordings used. */
export const SEMGREP_RULE_FILE = join(FIXTURE_DIR, "semgrep-rules.yml");
