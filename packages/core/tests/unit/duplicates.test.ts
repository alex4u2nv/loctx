/**
 * Tests for the token-window duplicate detector (#65).
 *
 * Pure-function: hash a sliding window of tokens, reject low-signal
 * windows (boilerplate). Cross-file aggregation is the StateStore's
 * job and is exercised separately in state.test.ts.
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  computeDuplicateWindows,
  isLicenseLikePath,
  winnowPositions,
} from "../../src/analyzers/duplicates.js";

/** mulberry32: small seeded PRNG so the randomized cases are reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random identifier tokens from a 5000-word vocabulary. */
function randomTokens(rand: () => number, n: number): string[] {
  return Array.from({ length: n }, () => `t${Math.floor(rand() * 5000)}`);
}

/** Brute-force winnowing reference: min per span, rightmost tie, dedupe. */
function winnowReference(hashes: ReadonlyArray<bigint | null>, w: number): number[] {
  const n = hashes.length;
  if (n === 0) return [];
  const span = Math.min(w, n);
  const picked = new Set<number>();
  for (let start = 0; start + span <= n; start += 1) {
    let best = -1;
    for (let i = start; i < start + span; i += 1) {
      const h = hashes[i];
      if (h === null || h === undefined) continue;
      if (best === -1 || h <= (hashes[best] as bigint)) best = i;
    }
    if (best !== -1) picked.add(best);
  }
  return [...picked].sort((a, b) => a - b);
}

describe("computeDuplicateWindows", () => {
  it("emits a window for content longer than the window size", () => {
    const code = Array.from({ length: 30 }, (_, i) => `function foo${i}() { return ${i}; }`).join(
      "\n",
    );
    const result = computeDuplicateWindows(code, { windowSize: 20, minUniqueTokens: 5 });
    expect(result.windows.length).toBeGreaterThan(0);
    expect(result.windowSize).toBe(20);
  });

  it("emits no window when content is shorter than window size", () => {
    const result = computeDuplicateWindows("function tiny() {}", { windowSize: 50 });
    expect(result.windows).toEqual([]);
  });

  it("rejects windows with too few distinct tokens", () => {
    // 60 occurrences of the same identifier — 1 distinct token only.
    const code = "x ".repeat(60);
    const result = computeDuplicateWindows(code, { windowSize: 50, minUniqueTokens: 15 });
    expect(result.windows).toEqual([]);
  });

  it("rejects windows dominated by a single token", () => {
    // 50 tokens where one identifier is 70% of the content.
    const tokens: string[] = [];
    for (let i = 0; i < 35; i += 1) tokens.push("foo");
    for (let i = 0; i < 15; i += 1) tokens.push(`var${i}`);
    const code = tokens.join(" ");
    const result = computeDuplicateWindows(code, {
      windowSize: 50,
      minUniqueTokens: 10,
      maxDominantTokenShare: 0.5,
    });
    expect(result.windows).toEqual([]);
  });

  it("identical content produces identical hashes (cross-file dedupe contract)", () => {
    const code = Array.from({ length: 60 }, (_, i) => `compute(${i});`).join("\n");
    const a = computeDuplicateWindows(code, { windowSize: 20, minUniqueTokens: 5 });
    const b = computeDuplicateWindows(code, { windowSize: 20, minUniqueTokens: 5 });
    expect(a.windows.length).toBeGreaterThan(0);
    const ah: bigint[] = a.windows.map((w) => w.hash);
    const bh: bigint[] = b.windows.map((w) => w.hash);
    expect(ah).toEqual(bh);
  });

  it("tracks line numbers per window", () => {
    const code = ["// line 1", ...Array.from({ length: 60 }, (_, i) => `tok${i}`)].join("\n");
    const result = computeDuplicateWindows(code, { windowSize: 20, minUniqueTokens: 5 });
    const first = result.windows[0];
    expect(first?.startLine).toBeGreaterThanOrEqual(1);
    expect(first?.endLine).toBeGreaterThan(first?.startLine ?? 0);
  });
});

describe("computeDuplicateWindows winnowing (#586)", () => {
  it("winnow: 1 keeps exactly the stride-1 windows that pass the filters, in order", () => {
    // One token per line, so token i sits on line i + 1. A low-variety
    // stretch in the middle makes some windows fail the filters.
    const tokens = [
      ...randomTokens(rng(7), 80),
      ...Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? "x" : "y")),
      ...randomTokens(rng(8), 80),
    ];
    const windowSize = 20;
    const minUniqueTokens = 10;
    const maxDominantTokenShare = 0.6;
    const result = computeDuplicateWindows(tokens.join("\n"), {
      windowSize,
      minUniqueTokens,
      maxDominantTokenShare,
      winnow: 1,
    });

    const expected: Array<{ hash: bigint; startLine: number; endLine: number }> = [];
    for (let i = 0; i + windowSize <= tokens.length; i += 1) {
      const slice = tokens.slice(i, i + windowSize);
      const counts = new Map<string, number>();
      for (const t of slice) counts.set(t, (counts.get(t) ?? 0) + 1);
      const dominant = Math.max(...counts.values()) / slice.length;
      if (counts.size < minUniqueTokens || dominant > maxDominantTokenShare) continue;
      expected.push({
        hash: createHash("sha1").update(slice.join("\x00"), "utf-8").digest().readBigInt64BE(0),
        startLine: i + 1,
        endLine: i + windowSize,
      });
    }
    // Sanity: the filter actually removed some windows.
    expect(expected.length).toBeLessThan(tokens.length - windowSize + 1);
    expect(result.windows).toEqual(expected);
    expect(result.candidateWindows).toBe(expected.length);
    expect(result.winnow).toBe(1);
  });

  it("the hash is the first 16 hex chars of the window's SHA-1", () => {
    const tokens = randomTokens(rng(3), 20);
    const result = computeDuplicateWindows(tokens.join(" "), {
      windowSize: 20,
      minUniqueTokens: 5,
      winnow: 1,
    });
    const hex = createHash("sha1").update(tokens.join("\x00"), "utf-8").digest("hex");
    const h = result.windows[0]?.hash;
    expect(typeof h).toBe("bigint");
    expect(
      BigInt.asUintN(64, h as bigint)
        .toString(16)
        .padStart(16, "0"),
    ).toBe(hex.slice(0, 16));
  });

  it("payload carries no per-window uniqueTokens/length and summarises the run", () => {
    const result = computeDuplicateWindows(randomTokens(rng(4), 400).join(" "));
    expect(result.winnow).toBe(25);
    expect(result.windowSize).toBe(50);
    expect(result.candidateWindows).toBe(351);
    expect(result.windows.length).toBeGreaterThan(0);
    for (const w of result.windows) {
      expect(Object.keys(w).sort()).toEqual(["endLine", "hash", "startLine"]);
      expect(typeof w.hash).toBe("bigint");
    }
  });

  it("guarantee (R3): a shared run of windowSize + winnow - 1 tokens is always co-selected", () => {
    const check = (seed: number, windowSize: number, winnow: number): void => {
      const rand = rng(seed);
      const shared = randomTokens(rand, windowSize + winnow - 1);
      const fileA = [
        ...randomTokens(rand, Math.floor(rand() * 200)),
        ...shared,
        ...randomTokens(rand, Math.floor(rand() * 200)),
      ];
      const fileB = [
        ...randomTokens(rand, Math.floor(rand() * 200)),
        ...shared,
        ...randomTokens(rand, Math.floor(rand() * 200)),
      ];
      const opts = { windowSize, winnow, minUniqueTokens: 5 };
      const a = new Set(computeDuplicateWindows(fileA.join(" "), opts).windows.map((w) => w.hash));
      const b = computeDuplicateWindows(fileB.join(" "), opts).windows.map((w) => w.hash);
      expect(
        b.some((h) => a.has(h)),
        `seed ${seed} (w=${windowSize}, winnow=${winnow})`,
      ).toBe(true);
    };
    for (let seed = 1; seed <= 200; seed += 1) check(seed, 20, 10);
    // Defaults: a 74-token run at window 50, winnow 25.
    check(9001, 50, 25);
  });

  it("density at defaults: stored windows are 5-11% of candidates on a 20k-token file", () => {
    const result = computeDuplicateWindows(randomTokens(rng(42), 20_000).join(" "));
    const share = result.windows.length / result.candidateWindows;
    // Expected 2 / (w + 1) = 7.7% at w = 25.
    expect(share).toBeGreaterThan(0.05);
    expect(share).toBeLessThan(0.11);
  });
});

describe("winnowPositions (#586)", () => {
  it("matches a brute-force reference on seeded random inputs", () => {
    const rand = rng(586);
    for (let c = 0; c < 500; c += 1) {
      const w = [1, 2, 5, 25][c % 4] as number;
      const n = Math.floor(rand() * 120);
      // Small value range forces ties; ~10% nulls stand in for filtered windows.
      const hashes = Array.from({ length: n }, () =>
        rand() < 0.1 ? null : BigInt(Math.floor(rand() * 40) - 20),
      );
      expect(winnowPositions(hashes, w), `case ${c}`).toEqual(winnowReference(hashes, w));
    }
  });

  it("selects nothing from an all-null span or an empty input", () => {
    expect(winnowPositions([], 5)).toEqual([]);
    expect(winnowPositions([null, null, null], 2)).toEqual([]);
    // Positions 2..4 are a null-only span; 0/1 and 5 are still selected.
    expect(winnowPositions([3n, 1n, null, null, null, 2n], 3)).toEqual([1, 5]);
  });

  it("n < w treats the input as one span and picks the rightmost minimum", () => {
    expect(winnowPositions([5n, 1n, 4n, 1n, 9n], 25)).toEqual([3]);
  });

  it("compares as signed 64-bit (SQLite INTEGER order)", () => {
    const min = -(2n ** 63n);
    const max = 2n ** 63n - 1n;
    expect(winnowPositions([max, min, 0n], 3)).toEqual([1]);
  });
});

describe("isLicenseLikePath", () => {
  it("matches license-family basenames, any case, with or without extension", () => {
    for (const p of [
      "LICENSE",
      "license",
      "LICENCE.md",
      "apps/mcp/LICENSE",
      "NOTICE",
      "COPYING.txt",
    ]) {
      expect(isLicenseLikePath(p)).toBe(true);
    }
  });
  it("does not match ordinary files", () => {
    for (const p of ["licenses.ts", "src/license-check.ts", "README.md", "noticeable.md"]) {
      expect(isLicenseLikePath(p)).toBe(false);
    }
  });
});
