/**
 * Lightweight duplicate-code detection (#65).
 *
 * No external dependency — token-window hashing in pure TypeScript.
 * Tokenises file content, slides a window of W tokens, hashes each
 * window, then keeps a winnowed subset (#586): the minimum hash in every
 * run of `winnow` consecutive windows. Any clone at least
 * `windowSize + winnow - 1` tokens long selects the same window in both
 * files, at a fraction of the rows. Persisted per-file into the
 * `duplicate_windows` table via the enrichment queue. The
 * cross-file collision step lives in the StateStore so we don't pay
 * an N² cost during indexing; aggregation runs on demand when an
 * agent or the CLI asks for duplicate groups.
 *
 * Defaults are conservative (window=50, min unique tokens=15, ignore
 * windows where the same token appears more than half the time) so
 * boilerplate (license headers, repeated imports) doesn't dominate.
 *
 * Out of scope: AST-aware clone detection (PMD CPD, jscpd) — heavier
 * deps, slower runs, marginal payoff for the 'show me likely
 * duplicates' use case loctx targets.
 */

import { createHash } from "node:crypto";

export const DUPLICATES_VERSION = 3; // v3: winnowed windows, stored in duplicate_windows

/**
 * License texts are identical across packages by DESIGN — flagging
 * them as duplication is pure noise (they were 800 of 979 findings on
 * loctx's own first report). Matched by basename, any case, with or
 * without an extension.
 */
export function isLicenseLikePath(path: string): boolean {
  const base = path.split(/[\\/]/).at(-1) ?? "";
  return /^(licen[cs]e|notice|copying)(\..*)?$/i.test(base);
}

export interface DuplicateWindow {
  /** First 8 bytes of the window's SHA-1 as a signed 64-bit integer. */
  readonly hash: bigint;
  /** First file line (1-based, inclusive) covered by the window. */
  readonly startLine: number;
  /** Last file line (1-based, inclusive) covered by the window. */
  readonly endLine: number;
}

export interface DuplicatesPayload {
  /** Winnowed selection, in token-position order. */
  readonly windows: ReadonlyArray<DuplicateWindow>;
  readonly windowSize: number;
  readonly minUniqueTokens: number;
  readonly winnow: number;
  /** Windows that passed the filters before winnowing. */
  readonly candidateWindows: number;
}

export interface DuplicatesOptions {
  /** Tokens per window. Larger = fewer false positives, more missed clones. */
  readonly windowSize?: number;
  /** Reject windows whose distinct-token count is below this. */
  readonly minUniqueTokens?: number;
  /**
   * Reject windows where the most-frequent token's share exceeds this
   * (e.g. `0.6` rejects windows that are >60% one identifier — usually
   * generated boilerplate or repeated punctuation).
   */
  readonly maxDominantTokenShare?: number;
  /** Winnowing window in consecutive window hashes. 1 keeps every window. */
  readonly winnow?: number;
}

const DEFAULT_OPTS: Required<DuplicatesOptions> = {
  windowSize: 50,
  minUniqueTokens: 15,
  maxDominantTokenShare: 0.6,
  winnow: 25,
};

/**
 * Build window-hash payload for a single file. Pure function — pass the
 * decoded text and a per-token line-number table; no I/O.
 */
export function computeDuplicateWindows(
  content: string,
  opts: DuplicatesOptions = {},
): DuplicatesPayload {
  const cfg = { ...DEFAULT_OPTS, ...opts };
  const winnow = Math.max(1, Math.floor(cfg.winnow));
  const tokens = tokenize(content);
  // One slot per stride-1 window position. Filtered windows keep their
  // slot as null (never selectable): dropping them would shift the
  // winnowing spans and break the detection guarantee.
  const hashes: Array<bigint | null> = [];
  for (let i = 0; i + cfg.windowSize <= tokens.length; i += 1) {
    const values = tokens.slice(i, i + cfg.windowSize).map((t) => t.value);
    const counts = countTokens(values);
    const passes =
      counts.size >= cfg.minUniqueTokens &&
      highestShare(counts, values.length) <= cfg.maxDominantTokenShare;
    hashes.push(passes ? hashTokens(values) : null);
  }

  const windows = winnowPositions(hashes, winnow).map((i) =>
    Object.freeze({
      hash: hashes[i] as bigint,
      startLine: tokens[i]?.line ?? 1,
      endLine: tokens[i + cfg.windowSize - 1]?.line ?? 1,
    }),
  );

  return Object.freeze({
    windows: Object.freeze(windows),
    windowSize: cfg.windowSize,
    minUniqueTokens: cfg.minUniqueTokens,
    winnow,
    candidateWindows: hashes.filter((h) => h !== null).length,
  });
}

/**
 * Robust winnowing (Schleimer et al.) over per-position window hashes.
 * For each span of `w` consecutive positions, select the position of the
 * minimum non-null hash, rightmost on ties; a span of only nulls selects
 * nothing. With `0 < n < w` the whole input is one span. Returns each
 * selected position once, ascending. `bigint` comparison matches SQLite's
 * signed INTEGER order.
 *
 * Monotonic deque, O(n): the deque holds positions with strictly
 * increasing hashes, so its head is the span minimum. A new hash evicts
 * every tail entry >= it, which is what makes ties resolve rightmost.
 */
export function winnowPositions(hashes: ReadonlyArray<bigint | null>, w: number): number[] {
  const n = hashes.length;
  if (n === 0) return [];
  const span = Math.min(Math.max(1, Math.floor(w)), n);
  const deque: number[] = [];
  let head = 0;
  const out: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const h = hashes[i];
    if (h !== null && h !== undefined) {
      while (deque.length > head && (hashes[deque[deque.length - 1] as number] as bigint) >= h) {
        deque.pop();
      }
      deque.push(i);
    }
    const spanStart = i - span + 1;
    if (spanStart < 0) continue;
    while (deque.length > head && (deque[head] as number) < spanStart) head += 1;
    const pick = deque[head];
    if (pick !== undefined && pick !== out[out.length - 1]) out.push(pick);
  }
  return out;
}

interface TokenWithLine {
  readonly value: string;
  readonly line: number;
}

/**
 * Word-shaped tokenizer. Splits on non-identifier characters (Unicode
 * letters/digits + underscore) and tracks the source line per token so
 * each window can report a useful range.
 */
function tokenize(content: string): TokenWithLine[] {
  const out: TokenWithLine[] = [];
  let line = 1;
  let buf = "";
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i] ?? "";
    if (/[\p{L}\p{N}_]/u.test(ch)) {
      buf += ch;
    } else {
      if (buf.length > 0) {
        out.push({ value: buf, line });
        buf = "";
      }
      if (ch === "\n") line += 1;
    }
  }
  if (buf.length > 0) out.push({ value: buf, line });
  return out;
}

function countTokens(tokens: ReadonlyArray<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const t of tokens) counts.set(t, (counts.get(t) ?? 0) + 1);
  return counts;
}

function highestShare(counts: ReadonlyMap<string, number>, total: number): number {
  let max = 0;
  for (const v of counts.values()) if (v > max) max = v;
  return total === 0 ? 0 : max / total;
}

/**
 * First 8 bytes of the SHA-1 as a signed 64-bit integer: fits a SQLite
 * INTEGER with no loss, and its hex form is the first 16 hex chars of
 * the pre-#586 40-char hash.
 */
function hashTokens(tokens: ReadonlyArray<string>): bigint {
  return createHash("sha1").update(tokens.join("\x00"), "utf-8").digest().readBigInt64BE(0);
}
