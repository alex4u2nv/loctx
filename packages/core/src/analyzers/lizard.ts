/**
 * Lizard complexity analyzer (#62).
 *
 * Lizard (https://github.com/terryyin/lizard) reports cyclomatic
 * complexity, NLOC, token count, and parameter count per function in
 * many languages. We invoke it as an external process; it is opt-in
 * via `analyzers.lizard.enabled` and disabled by default. Missing
 * binary is a soft failure.
 *
 * Output parsing
 * --------------
 * Lizard's CSV output (`lizard --csv <file>`) emits one row per
 * function:
 *
 *   NLOC,CCN,token,PARAM,length,location,file,function,long_name,start,end
 *
 * Lizard 1.23+ quotes the text fields (`long_name` carries the
 * parameter list, commas included) and writes `location` as
 * `name@from-to@file` (#598). Older versions wrote unquoted rows with
 * a `file:from-to` location and no start/end columns; both shapes
 * parse. We keep the columns we use and ignore the rest.
 */

import { execFileBackground } from "../proc.js";
import { BATCH_MAX_BUFFER, groupByTarget } from "./batch.js";
import type { BatchOutcome } from "./queue.js";
import { detectCommand } from "./rule-pack.js";

/** Bumped to 2 in #598: v1 rows were stored empty by the old parser. */
export const LIZARD_VERSION = 2;

export interface LizardFunctionMetric {
  readonly name: string;
  readonly nloc: number;
  readonly ccn: number;
  readonly tokens: number;
  readonly parameters: number;
  readonly lineFrom: number;
  readonly lineTo: number;
}

export interface LizardFileResult {
  readonly file: string;
  readonly functions: ReadonlyArray<LizardFunctionMetric>;
}

/**
 * Resolve the lizard command. Defaults to `lizard` on PATH; users
 * override via `analyzers.lizard.command` for venv installs or full
 * paths. Returns null when the binary is not reachable.
 */
export async function detectLizard(command = "lizard"): Promise<string | null> {
  // Python cold start can spike past 2s on a loaded machine; give the
  // detection path headroom so a working install isn't misreported as
  // missing (see detectSemgrep).
  return detectCommand(command, 8000);
}

/**
 * Run lizard against a single file, parse the CSV output, return
 * per-function metrics. Throws on non-zero exit; the caller
 * (`EnrichmentQueue` runner) translates that to a `failed` status.
 */
export async function runLizard(
  command: string,
  filePath: string,
  signal?: AbortSignal,
): Promise<LizardFileResult> {
  // The `signal` is wired through to Node's child_process so an aborted
  // task SIGTERMs the lizard child instead of letting it churn until
  // the internal 30s timeout (#197).
  const { stdout } = await execFileBackground(command, ["--csv", filePath], {
    timeout: 30_000,
    ...(signal !== undefined ? { signal } : {}),
  });
  return parseLizardCsv(filePath, stdout);
}

/**
 * Run lizard once over many files (#591): `lizard --csv <f1> <f2> …`
 * emits one row per function across all of them. Missing files and
 * unsupported extensions produce no rows and exit 0, exactly as a
 * per-file run does, so every target gets `{ ok: true }`. A non-zero
 * exit rejects, which sends the batch to the queue's per-file fallback.
 */
export async function runLizardBatch(
  command: string,
  files: ReadonlyArray<string>,
  opts: { readonly timeoutMs: number },
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, BatchOutcome>> {
  const { stdout } = await execFileBackground(command, ["--csv", ...files], {
    timeout: opts.timeoutMs,
    maxBuffer: BATCH_MAX_BUFFER,
    ...(signal !== undefined ? { signal } : {}),
  });
  const parsed = parseLizardCsvBatch(files, stdout);
  return new Map(
    files.map((f): [string, BatchOutcome] => [f, { ok: true, payload: parsed.get(f) }]),
  );
}

/**
 * Split a multi-file lizard CSV by its file column (#591). Every target
 * maps to `{ file: target, functions }`, empty when lizard reported no
 * rows for it, so each entry equals `parseLizardCsv(target, <that file's
 * own run>)`. Rows for paths outside `files` are dropped.
 */
export function parseLizardCsvBatch(
  files: ReadonlyArray<string>,
  csv: string,
): ReadonlyMap<string, LizardFileResult> {
  const rows = csvLines(csv).flatMap((line) => {
    const row = parseLizardRow(splitCsvLine(line));
    return row === null ? [] : [row];
  });
  const grouped = groupByTarget("lizard", files, rows, (row) => row.file);
  return new Map(
    files.map((f): [string, LizardFileResult] => [
      f,
      Object.freeze({
        file: f,
        functions: Object.freeze((grouped.get(f) ?? []).map((row) => row.metric)),
      }),
    ]),
  );
}

/** Non-empty, non-comment lines of lizard's CSV output (header included). */
function csvLines(csv: string): string[] {
  return csv
    .split(/\r?\n/)
    .map((raw) => raw.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

/**
 * Parse lizard's CSV output. Empty lines, `#` comment lines, the
 * header row and any row `parseLizardRow` rejects are skipped; one bad
 * row never fails the file.
 */
export function parseLizardCsv(file: string, csv: string): LizardFileResult {
  const functions = csvLines(csv).flatMap((line) => {
    const row = parseLizardRow(splitCsvLine(line));
    return row === null ? [] : [row.metric];
  });
  return Object.freeze({ file, functions: Object.freeze(functions) });
}

/**
 * Parse one split lizard CSV row. Columns:
 *   0 NLOC, 1 CCN, 2 token, 3 PARAM, 4 length, 5 location, 6 file,
 *   7 function, 8 long_name, 9 start, 10 end
 * The line range comes from columns 9 and 10 when both are numeric,
 * otherwise from the location. Null when the row is short, a metric is
 * non-numeric, or no line range can be found.
 */
export function parseLizardRow(
  cols: ReadonlyArray<string>,
): { file: string; metric: LizardFunctionMetric } | null {
  if (cols.length < 8) return null;
  const nloc = toCount(cols[0]);
  const ccn = toCount(cols[1]);
  const tokens = toCount(cols[2]);
  const parameters = toCount(cols[3]);
  if (nloc === null || ccn === null || tokens === null || parameters === null) return null;
  const range = columnRange(cols[9], cols[10]) ?? parseLocation(cols[5] ?? "");
  if (range === null) return null;
  return {
    file: cols[6] ?? "",
    metric: { name: (cols[7] ?? "").trim(), nloc, ccn, tokens, parameters, ...range },
  };
}

type LineRange = { lineFrom: number; lineTo: number };

/** Non-negative integer from a CSV cell; null when the cell is absent or not one. */
function toCount(cell: string | undefined): number | null {
  const trimmed = (cell ?? "").trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

function columnRange(start: string | undefined, end: string | undefined): LineRange | null {
  const lineFrom = toCount(start);
  const lineTo = toCount(end);
  return lineFrom === null || lineTo === null ? null : { lineFrom, lineTo };
}

/**
 * Location shapes, tried in order: lizard 1.23+ `name@from-to@file`,
 * legacy `file:from-to`, bare `from-to`.
 */
const LOCATION_PATTERNS: ReadonlyArray<RegExp> = [
  /@(\d+)-(\d+)@/,
  /:(\d+)-(\d+)$/,
  /^(\d+)-(\d+)$/,
];

function parseLocation(loc: string): LineRange | null {
  const trimmed = loc.trim();
  for (const pattern of LOCATION_PATTERNS) {
    const m = pattern.exec(trimmed);
    if (m !== null) return { lineFrom: Number(m[1]), lineTo: Number(m[2]) };
  }
  return null;
}

/**
 * Split one CSV line per RFC 4180: fields may be wrapped in double
 * quotes, a quoted field may contain commas, and `""` inside a quoted
 * field is a literal quote. Lizard never emits newlines inside a
 * field, so rows are split on line breaks before this runs.
 */
export function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (line[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      fields.push(field);
      field = "";
    } else field += ch;
  }
  fields.push(field);
  return fields;
}
