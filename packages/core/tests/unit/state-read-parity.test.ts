/**
 * Read-path parity for the single text store (#587). The expected values
 * below were captured from the pre-#587 build (text in the FTS5 content
 * table) on this exact fixture, so these tests pin that moving the text
 * into `chunk_text` changed no row, field, order or BM25 rank.
 */

import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FileId, type ProjectId, projectId, fileId as toFileId } from "../../src/models.js";
import { type ChunkInsert, type FileState, StateStore } from "../../src/storage/state.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

let tmp: string;
let store: StateStore;

const ALPHA = projectId("alpha");
const BETA = projectId("beta");

interface FixtureChunk {
  readonly id: string;
  readonly start: number;
  readonly end: number;
  readonly kind: string;
  readonly symbols: ReadonlyArray<string>;
  readonly document: string;
  readonly refs?: ChunkInsert["symbolRefs"];
}

function addFile(
  project: ProjectId,
  relPath: string,
  chunks: ReadonlyArray<FixtureChunk>,
  error: string | null = null,
): void {
  const fid = toFileId(`${project}:${relPath}`) as FileId;
  const file: FileState = {
    fileId: fid,
    projectId: project,
    relPath,
    size: 100,
    mtime: 1,
    contentSha: `sha-${relPath}`,
    indexedAt: "2026-01-01T00:00:00.000Z",
    embeddingIdentity: "fake|hash|d=16|n=1",
    error,
  };
  store.upsertFile(file);
  store.replaceChunks(
    fid,
    chunks.map((c) => ({
      chunkId: c.id,
      fileId: fid,
      projectId: project,
      relPath,
      startLine: c.start,
      endLine: c.end,
      kind: c.kind,
      symbols: c.symbols,
      document: c.document,
      ...(c.refs !== undefined ? { symbolRefs: c.refs } : {}),
    })),
  );
}

const FILLER_WORDS = [
  "alpha",
  "beta",
  "gamma",
  "delta",
  "epsilon",
  "zeta",
  "eta",
  "theta",
  "iota",
  "kappa",
  "lambda",
  "mu",
];

/** Two projects, nested paths, an errored file, symbol refs across files. */
function buildFixture(): void {
  store.upsertProject({ id: ALPHA, name: "alpha", root: join(tmp, "alpha") });
  store.upsertProject({ id: BETA, name: "beta", root: join(tmp, "beta") });
  addFile(ALPHA, "src/a.ts", [
    {
      id: "a1",
      start: 1,
      end: 4,
      kind: "function",
      symbols: ["helper"],
      document: "export function helper() {\n  return needle;\n}\n",
      refs: [{ symbol: "helper", kind: "def", line: 1 }],
    },
    {
      id: "a2",
      start: 6,
      end: 12,
      kind: "function",
      symbols: [],
      document:
        "const x = helper();\n// needle needle in a haystack of words\nconsole.log(x);\nlet y = 2;\nlet z = 3;\nlet w = 4;\n",
      refs: [{ symbol: "helper", kind: "call", line: 6 }],
    },
  ]);
  addFile(ALPHA, "src/lib/b.ts", [
    {
      id: "b1",
      start: 1,
      end: 3,
      kind: "class",
      symbols: ["Needle", "Thread"],
      document: "class Needle {}\nclass Thread {}\nimport { helper } from '../a';\n",
      refs: [{ symbol: "helper", kind: "import", line: 3 }],
    },
  ]);
  addFile(ALPHA, "docs/guide.md", [
    {
      id: "g1",
      start: 1,
      end: 5,
      kind: "section",
      symbols: ["Guide", "Finding a needle"],
      document: "# Guide\n\n## Finding a needle\n\nUse the helper to find the needle quickly.\n",
    },
  ]);
  addFile(
    ALPHA,
    "src/broken.ts",
    [
      {
        id: "e1",
        start: 1,
        end: 1,
        kind: "line_window",
        symbols: [],
        document: "needle in a broken file",
      },
    ],
    "parse failed",
  );
  // Text without the query term, so BM25's IDF is not degenerate.
  addFile(
    BETA,
    "lib/filler.ts",
    FILLER_WORDS.map((w, i) => ({
      id: `f${i}`,
      start: i * 2 + 1,
      end: i * 2 + 2,
      kind: "function",
      symbols: [],
      document: `${w} filler text\n`,
    })),
  );
  addFile(BETA, "lib/c.ts", [
    {
      id: "c1",
      start: 10,
      end: 14,
      kind: "function",
      symbols: ["helper"],
      document: "function helper(n) {\n  // a different needle\n  return n;\n}\n",
      refs: [
        { symbol: "helper", kind: "def", line: 10 },
        { symbol: "helper", kind: "reference", line: 12 },
      ],
    },
  ]);
}

beforeEach(() => {
  tmp = mkTmpDir();
  store = new StateStore(join(tmp, "state.db"));
  buildFixture();
});
afterEach(() => {
  store.close();
  rmTmpDir(tmp);
});

/** Plain-object projection so frozen arrays and branded ids compare as data. */
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

/**
 * {@link plain} with every BM25 `rank` rounded to 12 decimals. The score
 * is floating point and its last bit differs between platforms (macOS
 * arm64 and Linux x64), so both sides of a lexical comparison go through
 * this; every other field still compares exactly.
 */
const ranked = (v: unknown): unknown =>
  JSON.parse(JSON.stringify(v), (key, value) =>
    key === "rank" && typeof value === "number" ? Number(value.toFixed(12)) : value,
  );

describe("read-path parity across the #587 storage change", () => {
  it("searchLexical: all, project and subtree scopes", () => {
    expect(ranked(store.searchLexical({ query: "needle" }))).toEqual(ranked(EXPECTED_LEXICAL_ALL));
    expect(ranked(store.searchLexical({ query: "needle", projectId: ALPHA }))).toEqual(
      ranked(EXPECTED_LEXICAL_PROJECT),
    );
    expect(
      ranked(store.searchLexical({ query: "needle", projectId: ALPHA, relPathPrefix: "src/" })),
    ).toEqual(ranked(EXPECTED_LEXICAL_SUBTREE));
  });

  it("findLiteralMatches: all, project and subtree scopes", () => {
    expect(plain(store.findLiteralMatches("needle"))).toEqual(EXPECTED_LITERAL_ALL);
    expect(plain(store.findLiteralMatches("needle", { projectId: ALPHA }))).toEqual(
      EXPECTED_LITERAL_PROJECT,
    );
    expect(
      plain(store.findLiteralMatches("needle", { projectId: ALPHA, relPathPrefix: "src/lib" })),
    ).toEqual(EXPECTED_LITERAL_SUBTREE);
  });

  it("findSymbol in each project", () => {
    expect(plain(store.findSymbol(ALPHA, "helper"))).toEqual(EXPECTED_SYMBOL_ALPHA);
    expect(plain(store.findSymbol(BETA, "helper"))).toEqual(EXPECTED_SYMBOL_BETA);
  });
});

// ---- captured from the pre-#587 build -----------------------------------
const EXPECTED_LEXICAL_ALL: unknown = [
  {
    chunkId: "b1",
    fileId: "alpha:src/lib/b.ts",
    projectId: "alpha",
    relPath: "src/lib/b.ts",
    startLine: 1,
    endLine: 3,
    kind: "class",
    symbols: ["Needle", "Thread"],
    document: "class Needle {}\nclass Thread {}\nimport { helper } from '../a';\n",
    rank: -0.745854315765926,
  },
  {
    chunkId: "g1",
    fileId: "alpha:docs/guide.md",
    projectId: "alpha",
    relPath: "docs/guide.md",
    startLine: 1,
    endLine: 5,
    kind: "section",
    symbols: ["Guide", "Finding a needle"],
    document: "# Guide\n\n## Finding a needle\n\nUse the helper to find the needle quickly.\n",
    rank: -0.7451114329812986,
  },
  {
    chunkId: "e1",
    fileId: "alpha:src/broken.ts",
    projectId: "alpha",
    relPath: "src/broken.ts",
    startLine: 1,
    endLine: 1,
    kind: "line_window",
    symbols: [],
    document: "needle in a broken file",
    rank: -0.6920368905765252,
  },
  {
    chunkId: "a1",
    fileId: "alpha:src/a.ts",
    projectId: "alpha",
    relPath: "src/a.ts",
    startLine: 1,
    endLine: 4,
    kind: "function",
    symbols: ["helper"],
    document: "export function helper() {\n  return needle;\n}\n",
    rank: -0.6437967975156832,
  },
  {
    chunkId: "c1",
    fileId: "beta:lib/c.ts",
    projectId: "beta",
    relPath: "lib/c.ts",
    startLine: 10,
    endLine: 14,
    kind: "function",
    symbols: ["helper"],
    document: "function helper(n) {\n  // a different needle\n  return n;\n}\n",
    rank: -0.5324497357389493,
  },
  {
    chunkId: "a2",
    fileId: "alpha:src/a.ts",
    projectId: "alpha",
    relPath: "src/a.ts",
    startLine: 6,
    endLine: 12,
    kind: "function",
    symbols: [],
    document:
      "const x = helper();\n// needle needle in a haystack of words\nconsole.log(x);\nlet y = 2;\nlet z = 3;\nlet w = 4;\n",
    rank: -0.5024122758315807,
  },
];

const EXPECTED_LEXICAL_PROJECT: unknown = [
  {
    chunkId: "b1",
    fileId: "alpha:src/lib/b.ts",
    projectId: "alpha",
    relPath: "src/lib/b.ts",
    startLine: 1,
    endLine: 3,
    kind: "class",
    symbols: ["Needle", "Thread"],
    document: "class Needle {}\nclass Thread {}\nimport { helper } from '../a';\n",
    rank: -0.745854315765926,
  },
  {
    chunkId: "g1",
    fileId: "alpha:docs/guide.md",
    projectId: "alpha",
    relPath: "docs/guide.md",
    startLine: 1,
    endLine: 5,
    kind: "section",
    symbols: ["Guide", "Finding a needle"],
    document: "# Guide\n\n## Finding a needle\n\nUse the helper to find the needle quickly.\n",
    rank: -0.7451114329812986,
  },
  {
    chunkId: "e1",
    fileId: "alpha:src/broken.ts",
    projectId: "alpha",
    relPath: "src/broken.ts",
    startLine: 1,
    endLine: 1,
    kind: "line_window",
    symbols: [],
    document: "needle in a broken file",
    rank: -0.6920368905765252,
  },
  {
    chunkId: "a1",
    fileId: "alpha:src/a.ts",
    projectId: "alpha",
    relPath: "src/a.ts",
    startLine: 1,
    endLine: 4,
    kind: "function",
    symbols: ["helper"],
    document: "export function helper() {\n  return needle;\n}\n",
    rank: -0.6437967975156832,
  },
  {
    chunkId: "a2",
    fileId: "alpha:src/a.ts",
    projectId: "alpha",
    relPath: "src/a.ts",
    startLine: 6,
    endLine: 12,
    kind: "function",
    symbols: [],
    document:
      "const x = helper();\n// needle needle in a haystack of words\nconsole.log(x);\nlet y = 2;\nlet z = 3;\nlet w = 4;\n",
    rank: -0.5024122758315807,
  },
];

const EXPECTED_LEXICAL_SUBTREE: unknown = [
  {
    chunkId: "b1",
    fileId: "alpha:src/lib/b.ts",
    projectId: "alpha",
    relPath: "src/lib/b.ts",
    startLine: 1,
    endLine: 3,
    kind: "class",
    symbols: ["Needle", "Thread"],
    document: "class Needle {}\nclass Thread {}\nimport { helper } from '../a';\n",
    rank: -0.745854315765926,
  },
  {
    chunkId: "e1",
    fileId: "alpha:src/broken.ts",
    projectId: "alpha",
    relPath: "src/broken.ts",
    startLine: 1,
    endLine: 1,
    kind: "line_window",
    symbols: [],
    document: "needle in a broken file",
    rank: -0.6920368905765252,
  },
  {
    chunkId: "a1",
    fileId: "alpha:src/a.ts",
    projectId: "alpha",
    relPath: "src/a.ts",
    startLine: 1,
    endLine: 4,
    kind: "function",
    symbols: ["helper"],
    document: "export function helper() {\n  return needle;\n}\n",
    rank: -0.6437967975156832,
  },
  {
    chunkId: "a2",
    fileId: "alpha:src/a.ts",
    projectId: "alpha",
    relPath: "src/a.ts",
    startLine: 6,
    endLine: 12,
    kind: "function",
    symbols: [],
    document:
      "const x = helper();\n// needle needle in a haystack of words\nconsole.log(x);\nlet y = 2;\nlet z = 3;\nlet w = 4;\n",
    rank: -0.5024122758315807,
  },
];

const EXPECTED_LITERAL_ALL: unknown = [
  {
    projectId: "alpha",
    projectName: "alpha",
    relPath: "docs/guide.md",
    chunkId: "g1",
    chunkKind: "section",
    chunkStartLine: 1,
    chunkEndLine: 5,
    line: 3,
    column: 14,
    lineText: "## Finding a needle",
  },
  {
    projectId: "alpha",
    projectName: "alpha",
    relPath: "docs/guide.md",
    chunkId: "g1",
    chunkKind: "section",
    chunkStartLine: 1,
    chunkEndLine: 5,
    line: 5,
    column: 28,
    lineText: "Use the helper to find the needle quickly.",
  },
  {
    projectId: "beta",
    projectName: "beta",
    relPath: "lib/c.ts",
    chunkId: "c1",
    chunkKind: "function",
    chunkStartLine: 10,
    chunkEndLine: 14,
    line: 11,
    column: 18,
    lineText: "  // a different needle",
  },
  {
    projectId: "alpha",
    projectName: "alpha",
    relPath: "src/a.ts",
    chunkId: "a1",
    chunkKind: "function",
    chunkStartLine: 1,
    chunkEndLine: 4,
    line: 2,
    column: 10,
    lineText: "  return needle;",
  },
  {
    projectId: "alpha",
    projectName: "alpha",
    relPath: "src/a.ts",
    chunkId: "a2",
    chunkKind: "function",
    chunkStartLine: 6,
    chunkEndLine: 12,
    line: 7,
    column: 4,
    lineText: "// needle needle in a haystack of words",
  },
];

const EXPECTED_LITERAL_PROJECT: unknown = [
  {
    projectId: "alpha",
    projectName: "alpha",
    relPath: "docs/guide.md",
    chunkId: "g1",
    chunkKind: "section",
    chunkStartLine: 1,
    chunkEndLine: 5,
    line: 3,
    column: 14,
    lineText: "## Finding a needle",
  },
  {
    projectId: "alpha",
    projectName: "alpha",
    relPath: "docs/guide.md",
    chunkId: "g1",
    chunkKind: "section",
    chunkStartLine: 1,
    chunkEndLine: 5,
    line: 5,
    column: 28,
    lineText: "Use the helper to find the needle quickly.",
  },
  {
    projectId: "alpha",
    projectName: "alpha",
    relPath: "src/a.ts",
    chunkId: "a1",
    chunkKind: "function",
    chunkStartLine: 1,
    chunkEndLine: 4,
    line: 2,
    column: 10,
    lineText: "  return needle;",
  },
  {
    projectId: "alpha",
    projectName: "alpha",
    relPath: "src/a.ts",
    chunkId: "a2",
    chunkKind: "function",
    chunkStartLine: 6,
    chunkEndLine: 12,
    line: 7,
    column: 4,
    lineText: "// needle needle in a haystack of words",
  },
];

const EXPECTED_LITERAL_SUBTREE: unknown = [];

const EXPECTED_SYMBOL_ALPHA: unknown = {
  defs: [
    {
      symbol: "helper",
      projectId: "alpha",
      fileId: "alpha:src/a.ts",
      chunkId: "a1",
      line: 1,
      kind: "def",
      relPath: "src/a.ts",
      chunkStartLine: 1,
      chunkEndLine: 4,
      document: "export function helper() {\n  return needle;\n}\n",
    },
  ],
  refs: [
    {
      symbol: "helper",
      projectId: "alpha",
      fileId: "alpha:src/a.ts",
      chunkId: "a2",
      line: 6,
      kind: "call",
      relPath: "src/a.ts",
      chunkStartLine: 6,
      chunkEndLine: 12,
      document:
        "const x = helper();\n// needle needle in a haystack of words\nconsole.log(x);\nlet y = 2;\nlet z = 3;\nlet w = 4;\n",
    },
    {
      symbol: "helper",
      projectId: "alpha",
      fileId: "alpha:src/lib/b.ts",
      chunkId: "b1",
      line: 3,
      kind: "import",
      relPath: "src/lib/b.ts",
      chunkStartLine: 1,
      chunkEndLine: 3,
      document: "class Needle {}\nclass Thread {}\nimport { helper } from '../a';\n",
    },
  ],
};

const EXPECTED_SYMBOL_BETA: unknown = {
  defs: [
    {
      symbol: "helper",
      projectId: "beta",
      fileId: "beta:lib/c.ts",
      chunkId: "c1",
      line: 10,
      kind: "def",
      relPath: "lib/c.ts",
      chunkStartLine: 10,
      chunkEndLine: 14,
      document: "function helper(n) {\n  // a different needle\n  return n;\n}\n",
    },
  ],
  refs: [
    {
      symbol: "helper",
      projectId: "beta",
      fileId: "beta:lib/c.ts",
      chunkId: "c1",
      line: 12,
      kind: "reference",
      relPath: "lib/c.ts",
      chunkStartLine: 10,
      chunkEndLine: 14,
      document: "function helper(n) {\n  // a different needle\n  return n;\n}\n",
    },
  ],
};
