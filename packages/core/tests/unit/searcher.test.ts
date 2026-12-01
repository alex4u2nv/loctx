import { describe, expect, it, vi } from "vitest";
import type { WorkspaceDiscovery } from "../../src/discovery.js";
import type { EmbeddingProvider } from "../../src/embeddings/index.js";
import { type AnalyzerMetadata, type Project, projectId } from "../../src/models.js";
import { WorkspaceSearcher } from "../../src/retrieval/searcher.js";
import type { LexicalMatch, LexicalQuery, StateStore } from "../../src/storage/state.js";
import type { VectorMatch, VectorQuery, VectorStore } from "../../src/storage/vectors.js";

function fakeProject(idStr: string, name: string, root: string): Project {
  return Object.freeze({ id: projectId(idStr), name, root });
}

function fakeVectors(
  matches: ReadonlyArray<VectorMatch>,
  capture?: { lastQuery: VectorQuery | null },
): VectorStore {
  return {
    async query(q: VectorQuery): Promise<VectorMatch[]> {
      if (capture !== undefined) capture.lastQuery = q;
      return [...matches];
    },
  } as unknown as VectorStore;
}

function fakeEmbeddings(): EmbeddingProvider {
  return {
    identity: { provider: "fake", model: "test", dimension: 4, normalize: true },
    async embedQuery() {
      return [0, 0, 0, 0];
    },
    async embedDocuments(docs: ReadonlyArray<string>) {
      return docs.map(() => [0, 0, 0, 0]);
    },
  } as unknown as EmbeddingProvider;
}

function fakeDiscovery(projects: Project[]): WorkspaceDiscovery {
  return {
    discoverProjects: () => projects,
    // Mimic the real resolveProject: walk upward and return the *deepest*
    // (longest-root) project containing cwd. Real impl walks dirname chain
    // until it finds a marker; the depth ordering matches the behavior the
    // tests for #276 need to exercise.
    resolveProject: (cwd: string) => {
      const containing = projects.filter((p) => cwd === p.root || cwd.startsWith(`${p.root}/`));
      if (containing.length === 0) return null;
      return containing.reduce((a, b) => (b.root.length > a.root.length ? b : a));
    },
  } as unknown as WorkspaceDiscovery;
}

interface StateCapture {
  lastQuery: LexicalQuery | null;
}

interface FakeIndexedProject {
  readonly id: string;
  readonly name: string;
  readonly root: string;
  readonly active?: boolean;
  readonly lifecycle?: "awake" | "sleeping" | "archived";
  readonly lifecycleOp?: "archiving" | "restoring" | null;
}

function fakeState(
  matches: ReadonlyArray<LexicalMatch> = [],
  capture?: StateCapture,
  indexed: ReadonlyArray<FakeIndexedProject> = [],
): StateStore {
  return {
    searchLexical: (q: LexicalQuery): LexicalMatch[] => {
      if (capture !== undefined) capture.lastQuery = q;
      return [...matches];
    },
    // Searcher batch-fetches analyzer metadata after fusion (#60). The
    // unit suite isn't testing analyzer ranking; return empty so the
    // existing assertions stay focused on RRF + scope behavior.
    getAnalyzersByChunkIds: () => new Map(),
    // Authority ranking (#427) queries the cross-link graph; no links in
    // these unit fixtures, so every file has 0 inbound references. The
    // searcher batches these via inboundCounts (#446).
    inboundCount: () => 0,
    // Vector-only hits take their snippet from chunk_text (#587).
    getChunkDocuments: () => new Map<string, string>(),
    inboundCounts: () => new Map<string, number>(),
    // Enrichment surfacing (lizard, etc.) reads file_enrichments via
    // getFile + getFileEnrichment. Stub them to nothing so the suite
    // doesn't have to opt in to those tables for every test.
    getFile: () => null,
    getFileEnrichment: () => null,
    // Scope resolver (#276) consults listProjects to prefer indexed
    // ancestors over discovery-detected markers.
    listProjects: () =>
      indexed.map((p) => ({
        id: projectId(p.id),
        name: p.name,
        root: p.root,
        lastIndexedAt: "2026-05-17T00:00:00.000Z",
        lastReconciledAt: null,
        active: p.active ?? true,
        lifecycle: p.lifecycle ?? "awake",
        lifecycleChangedAt: p.lifecycle === undefined ? null : "2026-11-01T00:00:00.000Z",
        lifecycleOp: p.lifecycleOp ?? null,
      })),
  } as unknown as StateStore;
}

const baseMeta = {
  rel_path: "src/a.ts",
  start_line: 10,
  end_line: 20,
  language: "ts",
  kind: "function",
  symbols: "foo",
};

describe("WorkspaceSearcher result enrichment", () => {
  it("attaches projectName, projectRoot and absPath when the project is on disk", async () => {
    const proj = fakeProject("p1", "demo", "/tmp/demo");
    const searcher = new WorkspaceSearcher(
      fakeVectors([
        {
          chunkId: "c1",
          score: 0.9,
          metadata: { ...baseMeta, project_id: "p1" },
        },
      ]),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      fakeState(),
    );

    const response = await searcher.search({ query: "foo" });
    const [hit] = response.results;
    expect(hit?.projectId).toBe("p1");
    expect(hit?.projectName).toBe("demo");
    expect(hit?.projectRoot).toBe("/tmp/demo");
    expect(hit?.relPath).toBe("src/a.ts");
    expect(hit?.absPath).toBe("/tmp/demo/src/a.ts");
    // Vector-only hit (no lexical match) → sources is just ["vector"].
    expect(hit?.sources).toEqual(["vector"]);
  });

  it("returns null projectRoot/absPath for chunks whose project is no longer registered", async () => {
    const searcher = new WorkspaceSearcher(
      fakeVectors([
        {
          chunkId: "c2",
          score: 0.5,
          metadata: { ...baseMeta, project_id: "ghost" },
        },
      ]),
      fakeEmbeddings(),
      fakeDiscovery([]),
      fakeState(),
    );

    const response = await searcher.search({ query: "foo" });
    const [hit] = response.results;
    expect(hit?.projectId).toBe("ghost");
    expect(hit?.projectName).toBe("");
    expect(hit?.projectRoot).toBeNull();
    expect(hit?.absPath).toBeNull();
    expect(hit?.relPath).toBe("src/a.ts");
  });

  it("attaches quality-analyzer findings overlapping the chunk's range (#522)", async () => {
    const proj = fakeProject("p1", "demo", "/tmp/demo");
    const payloadJson = JSON.stringify({
      analyzer: "quality",
      toolVersion: "1",
      findings: [
        // File-level anchor (line 1) — outside the chunk's 10-20 range.
        {
          ruleId: "quality/god-file",
          severity: "warning",
          message: "big",
          category: "architecture",
          lineFrom: 1,
          lineTo: 1,
        },
        // Overlaps the chunk — must be attached.
        {
          ruleId: "quality/deep-nesting",
          severity: "info",
          message: "deep",
          category: "complexity",
          lineFrom: 12,
          lineTo: 18,
        },
      ],
    });
    const state = fakeState();
    (state as { getFile: unknown }).getFile = () => ({ fileId: "f1" });
    (state as { getFileEnrichment: unknown }).getFileEnrichment = (
      _fileId: string,
      analyzer: string,
    ) => (analyzer === "quality" ? { status: "complete", payloadJson } : null);

    const searcher = new WorkspaceSearcher(
      fakeVectors([
        {
          chunkId: "c1",
          score: 0.9,
          metadata: { ...baseMeta, project_id: "p1" },
        },
      ]),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      state,
    );

    const response = await searcher.search({ query: "foo" });
    const [hit] = response.results;
    const findings = hit?.enrichments.findings ?? [];
    expect(findings.map((f) => f.ruleId)).toEqual(["quality/deep-nesting"]);
    expect(findings[0]?.analyzer).toBe("quality");
  });

  it("works for `all` scope across multiple projects", async () => {
    const a = fakeProject("p1", "alpha", "/tmp/alpha");
    const b = fakeProject("p2", "beta", "/tmp/beta");
    const searcher = new WorkspaceSearcher(
      fakeVectors([
        { chunkId: "c1", score: 0.9, metadata: { ...baseMeta, project_id: "p1" } },
        {
          chunkId: "c2",
          score: 0.8,
          metadata: { ...baseMeta, project_id: "p2", rel_path: "lib/b.ts" },
        },
      ]),
      fakeEmbeddings(),
      fakeDiscovery([a, b]),
      fakeState(),
    );

    const response = await searcher.search({ query: "x" });
    expect(response.results.map((r) => r.absPath)).toEqual([
      "/tmp/alpha/src/a.ts",
      "/tmp/beta/lib/b.ts",
    ]);
  });
});

describe("authority ranking (#427)", () => {
  it("lifts a heavily-referenced canonical doc above a higher-scored derivative", async () => {
    const proj = fakeProject("p1", "docs", "/tmp/docs");
    const state = {
      searchLexical: () => [],
      getAnalyzersByChunkIds: () => new Map(),
      // governance.md is linked by 10 other docs; the slide deck by none.
      // The searcher batches these via inboundCounts (#446).
      getChunkDocuments: () => new Map<string, string>(),
      inboundCounts: (paths: ReadonlyArray<string>) =>
        new Map(paths.map((p) => [p, p.endsWith("governance.md") ? 10 : 0])),
      getFile: () => null,
      getFileEnrichment: () => null,
      listProjects: () => [
        {
          id: projectId("p1"),
          name: "docs",
          root: "/tmp/docs",
          lastIndexedAt: "2026-01-01T00:00:00.000Z",
          lastReconciledAt: null,
          active: true,
        },
      ],
    } as unknown as StateStore;
    const searcher = new WorkspaceSearcher(
      fakeVectors([
        // The derivative slide ranks higher by raw similarity…
        {
          chunkId: "deck",
          score: 0.9,
          metadata: { ...baseMeta, project_id: "p1", rel_path: "presentations/deck.md" },
        },
        // …the canonical process doc lower.
        {
          chunkId: "gov",
          score: 0.5,
          metadata: { ...baseMeta, project_id: "p1", rel_path: "governance.md" },
        },
      ]),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      state,
    );

    const response = await searcher.search({ query: "approval gate" });
    // Authority boost (10 inbound) + derivative penalty flips the order.
    expect(response.results[0]?.relPath).toBe("governance.md");
    expect(response.results[0]?.referencedBy).toBe(10);
    expect(response.results[0]?.matchReasons).toContain("authoritative");
    const deck = response.results.find((r) => r.relPath === "presentations/deck.md");
    expect(deck?.matchReasons).toContain("derivative");
    expect(deck?.referencedBy).toBe(0);
  });
});

describe("WorkspaceSearcher path-based scope", () => {
  const a = fakeProject("p1", "alpha", "/tmp/alpha");
  const b = fakeProject("p2", "beta", "/tmp/beta");

  function searcherWith(matches: VectorMatch[], state: StateStore = fakeState()) {
    return new WorkspaceSearcher(
      fakeVectors(matches),
      fakeEmbeddings(),
      fakeDiscovery([a, b]),
      state,
    );
  }

  it("resolves a project root path to project scope", async () => {
    const r = await searcherWith([]).search({ query: "x", path: "/tmp/alpha" });
    expect(r.resolvedScope.mode).toBe("project");
    expect(r.resolvedScope.project?.id).toBe("p1");
    expect(r.resolvedScope.relPrefix).toBeNull();
    expect(r.warnings).toHaveLength(0);
  });

  it("resolves a path inside a project to subtree scope with the leftover as a relPrefix", async () => {
    const r = await searcherWith([]).search({ query: "x", path: "/tmp/alpha/src/auth" });
    expect(r.resolvedScope.mode).toBe("subtree");
    expect(r.resolvedScope.project?.id).toBe("p1");
    expect(r.resolvedScope.relPrefix).toBe("src/auth/");
  });

  it("pushes path-prefix into the vector WHERE clause", async () => {
    const vectorCapture: { lastQuery: VectorQuery | null } = { lastQuery: null };
    const searcher = new WorkspaceSearcher(
      fakeVectors([], vectorCapture),
      fakeEmbeddings(),
      fakeDiscovery([a, b]),
      fakeState(),
    );
    await searcher.search({ query: "x", path: "/tmp/alpha/src/auth" });
    expect(vectorCapture.lastQuery?.where).toContain("project_id = 'p1'");
    expect(vectorCapture.lastQuery?.where).toContain("rel_path LIKE 'src/auth/%'");
  });

  it("pushes path-prefix into the lexical query", async () => {
    const lexCapture: StateCapture = { lastQuery: null };
    const searcher = new WorkspaceSearcher(
      fakeVectors([]),
      fakeEmbeddings(),
      fakeDiscovery([a, b]),
      fakeState([], lexCapture),
    );
    await searcher.search({ query: "auth", path: "/tmp/alpha/src/auth" });
    expect(lexCapture.lastQuery?.projectId).toBe("p1");
    expect(lexCapture.lastQuery?.relPathPrefix).toBe("src/auth/");
    // Searcher converts natural-language input into an FTS5 OR expression
    // with each token quoted; single-token query becomes `"auth"`.
    expect(lexCapture.lastQuery?.query).toBe('"auth"');
  });

  it("warns and falls back to all when path is outside every indexed project", async () => {
    const r = await searcherWith([]).search({ query: "x", path: "/etc" });
    expect(r.resolvedScope.mode).toBe("all");
    expect(r.resolvedScope.project).toBeNull();
    expect(r.warnings.length).toBeGreaterThan(0);
    expect(r.warnings[0]).toMatch(/not inside any indexed project/);
  });

  it("omitting path searches all", async () => {
    const r = await searcherWith([]).search({ query: "x" });
    expect(r.resolvedScope.mode).toBe("all");
    expect(r.warnings).toHaveLength(0);
  });
});

describe("WorkspaceSearcher scope prefers indexed ancestor (#276)", () => {
  // Monorepo root is indexed; the inner package has its own marker but is
  // NOT in state. Discovery surfaces both. Scope resolution should pick the
  // indexed parent and rewrite relPrefix from the parent's root.
  const monorepoRoot = "/tmp/loctx";
  const innerPkg = "/tmp/loctx/apps/cli";
  const outer = fakeProject("outer", "loctx", monorepoRoot);
  const inner = fakeProject("inner", "cli", innerPkg);

  it("falls back to indexed parent when the inner marker isn't indexed", async () => {
    const searcher = new WorkspaceSearcher(
      fakeVectors([]),
      fakeEmbeddings(),
      fakeDiscovery([outer, inner]),
      fakeState([], undefined, [{ id: "outer", name: "loctx", root: monorepoRoot }]),
    );
    const r = await searcher.search({ query: "x", path: "/tmp/loctx/apps/cli/src" });
    expect(r.resolvedScope.mode).toBe("subtree");
    expect(r.resolvedScope.project?.id).toBe("outer");
    expect(r.resolvedScope.relPrefix).toBe("apps/cli/src/");
    expect(r.warnings.some((w) => /unindexed inner project/.test(w))).toBe(true);
  });

  it("uses the inner project when it IS indexed (no warning)", async () => {
    const searcher = new WorkspaceSearcher(
      fakeVectors([]),
      fakeEmbeddings(),
      fakeDiscovery([outer, inner]),
      fakeState([], undefined, [
        { id: "outer", name: "loctx", root: monorepoRoot },
        { id: "inner", name: "cli", root: innerPkg },
      ]),
    );
    const r = await searcher.search({ query: "x", path: "/tmp/loctx/apps/cli/src" });
    expect(r.resolvedScope.mode).toBe("subtree");
    expect(r.resolvedScope.project?.id).toBe("inner");
    expect(r.resolvedScope.relPrefix).toBe("src/");
    expect(r.warnings).toHaveLength(0);
  });

  it("skips inactive indexed-ancestor candidates", async () => {
    const searcher = new WorkspaceSearcher(
      fakeVectors([]),
      fakeEmbeddings(),
      fakeDiscovery([outer, inner]),
      fakeState([], undefined, [{ id: "outer", name: "loctx", root: monorepoRoot, active: false }]),
    );
    const r = await searcher.search({ query: "x", path: "/tmp/loctx/apps/cli/src" });
    // No indexed ancestor available → falls back to the marker project (inner),
    // preserving prior behavior for projects the user hasn't activated.
    expect(r.resolvedScope.project?.id).toBe("inner");
    expect(r.warnings).toHaveLength(0);
  });
});

describe("WorkspaceSearcher hybrid retrieval (RRF)", () => {
  const proj = fakeProject("p1", "demo", "/tmp/demo");

  function lex(chunkId: string, relPath: string, document: string, rank = -1): LexicalMatch {
    return {
      chunkId,
      fileId: "f1" as never,
      projectId: proj.id,
      relPath,
      startLine: 1,
      endLine: 5,
      kind: "function",
      symbols: Object.freeze(["foo"]),
      document,
      rank,
    };
  }

  it("fuses vector and lexical hits with RRF and reports both sources", async () => {
    const vectorMatches: VectorMatch[] = [
      {
        chunkId: "c1",
        score: 0.95,
        metadata: { ...baseMeta, project_id: "p1", rel_path: "a.ts" },
      },
      {
        chunkId: "c2",
        score: 0.5,
        metadata: { ...baseMeta, project_id: "p1", rel_path: "b.ts" },
      },
    ];
    const lexicalMatches = [
      lex("c1", "a.ts", "lexical match for c1", -1.5),
      lex("c3", "c.ts", "lexical only", -1.0),
    ];
    const searcher = new WorkspaceSearcher(
      fakeVectors(vectorMatches),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      fakeState(lexicalMatches),
    );

    const r = await searcher.search({ query: "foo" });

    // c1 gets RRF contributions from both branches at rank 1 and 1 → highest.
    // c2 only from vector at rank 2. c3 only from lexical at rank 2.
    expect(r.results[0]?.chunkId).toBeUndefined(); // SearchResult doesn't expose chunkId
    expect(r.results[0]?.relPath).toBe("a.ts");
    expect(r.results[0]?.sources).toEqual(["lexical", "vector"]);

    const aux = r.results.slice(1).map((x) => x.relPath);
    expect(aux).toContain("b.ts");
    expect(aux).toContain("c.ts");
  });

  it("returns no results when both branches are empty", async () => {
    const searcher = new WorkspaceSearcher(
      fakeVectors([]),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      fakeState([]),
    );
    const r = await searcher.search({ query: "nope" });
    expect(r.results).toHaveLength(0);
  });

  it("vector-only mode skips the lexical branch entirely", async () => {
    const lexCapture: StateCapture = { lastQuery: null };
    const searcher = new WorkspaceSearcher(
      fakeVectors([
        {
          chunkId: "c1",
          score: 0.9,
          metadata: { ...baseMeta, project_id: "p1" },
        },
      ]),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      fakeState([], lexCapture),
      { mode: "vector", rrfK: 60 },
    );
    const r = await searcher.search({ query: "foo" });
    expect(lexCapture.lastQuery).toBeNull();
    expect(r.results[0]?.sources).toEqual(["vector"]);
  });

  it("lexical-only mode skips embedding + vector query", async () => {
    const vectorCapture: { lastQuery: VectorQuery | null } = { lastQuery: null };
    const searcher = new WorkspaceSearcher(
      fakeVectors([], vectorCapture),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      fakeState([lex("c1", "a.ts", "lexical hit")]),
      { mode: "lexical", rrfK: 60 },
    );
    const r = await searcher.search({ query: "foo" });
    expect(vectorCapture.lastQuery).toBeNull();
    expect(r.results[0]?.sources).toEqual(["lexical"]);
  });

  it("falls back to vector-only when lexical branch throws", async () => {
    const throwing: StateStore = {
      searchLexical: vi.fn(() => {
        throw new Error("FTS5 syntax error");
      }),
      getAnalyzersByChunkIds: () => new Map(),
      inboundCount: () => 0,
      getChunkDocuments: () => new Map<string, string>(),
      inboundCounts: () => new Map<string, number>(),
      getFile: () => null,
      getFileEnrichment: () => null,
      // Lifecycle notices (#593) read one listProjects() snapshot.
      listProjects: () => [],
    } as unknown as StateStore;
    const searcher = new WorkspaceSearcher(
      fakeVectors([
        {
          chunkId: "c1",
          score: 0.9,
          metadata: { ...baseMeta, project_id: "p1" },
        },
      ]),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      throwing,
    );
    const r = await searcher.search({ query: "with: bad syntax" });
    expect(r.results).toHaveLength(1);
    expect(r.results[0]?.sources).toEqual(["vector"]);
  });
});

describe("WorkspaceSearcher analyzer-driven match reasons (#60)", () => {
  const proj = fakeProject("p1", "demo", "/tmp/demo");

  function meta(partial: Partial<AnalyzerMetadata>): AnalyzerMetadata {
    return Object.freeze({
      imports: Object.freeze<string[]>([]),
      exports: Object.freeze<string[]>([]),
      calls: Object.freeze<string[]>([]),
      maxNestingDepth: 0,
      maxLoopDepth: 0,
      paramCount: 0,
      hasAsync: false,
      hasRecursionHint: false,
      riskyCalls: Object.freeze<string[]>([]),
      analysisSource: "tree-sitter",
      analysisVersion: 1,
      ...partial,
    });
  }

  function stateWithAnalyzers(
    matches: ReadonlyArray<LexicalMatch>,
    byChunk: Record<string, AnalyzerMetadata>,
  ): StateStore {
    return {
      searchLexical: () => [...matches],
      getChunkDocuments: () => new Map<string, string>(),
      inboundCounts: () => new Map<string, number>(),
      getAnalyzersByChunkIds: (ids: ReadonlyArray<string>) => {
        const m = new Map<string, AnalyzerMetadata | null>();
        for (const id of ids) m.set(id, byChunk[id] ?? null);
        return m;
      },
      inboundCount: () => 0,
      getFile: () => null,
      getFileEnrichment: () => null,
      // Lifecycle notices (#593) read one listProjects() snapshot.
      listProjects: () => [],
    } as unknown as StateStore;
  }

  it("fires symbol_match + exported when an exported name appears in the query", async () => {
    const searcher = new WorkspaceSearcher(
      fakeVectors([
        {
          chunkId: "c1",
          score: 0.8,
          metadata: { ...baseMeta, project_id: "p1", rel_path: "auth.ts" },
        },
      ]),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      stateWithAnalyzers([], { c1: meta({ exports: ["authenticateUser"] }) }),
    );
    const r = await searcher.search({ query: "authenticateUser please" });
    expect(r.results[0]?.matchReasons).toEqual(
      expect.arrayContaining(["symbol_match", "exported"]),
    );
  });

  it("fires risky_call_category only when the query mentions the category", async () => {
    const searcher = new WorkspaceSearcher(
      fakeVectors([
        {
          chunkId: "r1",
          score: 0.5,
          metadata: { ...baseMeta, project_id: "p1", rel_path: "shell.ts" },
        },
      ]),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      stateWithAnalyzers([], { r1: meta({ riskyCalls: ["exec", "spawn"] }) }),
    );
    const yes = await searcher.search({ query: "where do we exec a shell command" });
    expect(yes.results[0]?.matchReasons).toContain("risky_call_category");
    const no = await searcher.search({ query: "innocuous query" });
    expect(no.results[0]?.matchReasons).not.toContain("risky_call_category");
  });

  it("fires complexity_signal only when the query asks for it AND the chunk qualifies", async () => {
    const searcher = new WorkspaceSearcher(
      fakeVectors([
        {
          chunkId: "x1",
          score: 0.5,
          metadata: { ...baseMeta, project_id: "p1", rel_path: "nested.ts" },
        },
      ]),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      stateWithAnalyzers([], { x1: meta({ maxNestingDepth: 6 }) }),
    );
    const yes = await searcher.search({ query: "deeply nested function" });
    expect(yes.results[0]?.matchReasons).toContain("complexity_signal");
    const no = await searcher.search({ query: "function" });
    expect(no.results[0]?.matchReasons).not.toContain("complexity_signal");
  });

  it("attaches analyzer payload (or null when missing) to every result", async () => {
    const searcher = new WorkspaceSearcher(
      fakeVectors([
        {
          chunkId: "c1",
          score: 0.5,
          metadata: { ...baseMeta, project_id: "p1", rel_path: "a.ts" },
        },
        {
          chunkId: "c2",
          score: 0.4,
          metadata: { ...baseMeta, project_id: "p1", rel_path: "b.ts" },
        },
      ]),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      stateWithAnalyzers([], { c1: meta({ hasAsync: true }) }),
    );
    const r = await searcher.search({ query: "anything" });
    const c1 = r.results.find((x) => x.relPath === "a.ts");
    const c2 = r.results.find((x) => x.relPath === "b.ts");
    expect(c1?.analyzer?.hasAsync).toBe(true);
    expect(c2?.analyzer).toBeNull();
  });
});

describe("WorkspaceSearcher coverage expansion (#72)", () => {
  const proj = fakeProject("p1", "demo", "/tmp/demo");

  function meta(partial: Partial<AnalyzerMetadata>): AnalyzerMetadata {
    return Object.freeze({
      imports: Object.freeze<string[]>([]),
      exports: Object.freeze<string[]>([]),
      calls: Object.freeze<string[]>([]),
      maxNestingDepth: 0,
      maxLoopDepth: 0,
      paramCount: 0,
      hasAsync: false,
      hasRecursionHint: false,
      riskyCalls: Object.freeze<string[]>([]),
      analysisSource: "tree-sitter",
      analysisVersion: 1,
      ...partial,
    });
  }

  function makeState(opts: {
    analyzersByChunk: Record<string, AnalyzerMetadata>;
    findSymbolBy?: (
      id: string,
      sym: string,
    ) => {
      defs: Array<{
        relPath: string;
        chunkStartLine: number;
        chunkEndLine: number;
        chunkId: string;
        kind: string;
        projectId: string;
      }>;
      refs: Array<{
        relPath: string;
        chunkStartLine: number;
        chunkEndLine: number;
        chunkId: string;
        kind: string;
        projectId: string;
      }>;
    };
  }): StateStore {
    return {
      searchLexical: () => [],
      getChunkDocuments: () => new Map<string, string>(),
      inboundCounts: () => new Map<string, number>(),
      getAnalyzersByChunkIds: (ids: ReadonlyArray<string>) => {
        const m = new Map<string, AnalyzerMetadata | null>();
        for (const id of ids) m.set(id, opts.analyzersByChunk[id] ?? null);
        return m;
      },
      findSymbol: opts.findSymbolBy
        ? (id: string, sym: string) => opts.findSymbolBy?.(id, sym) ?? { defs: [], refs: [] }
        : () => ({ defs: [], refs: [] }),
      inboundCount: () => 0,
      getFile: () => null,
      getFileEnrichment: () => null,
      // Lifecycle notices (#593) read one listProjects() snapshot.
      listProjects: () => [],
    } as unknown as StateStore;
  }

  it("expands top hits with caller-of: results when coverage=true", async () => {
    const searcher = new WorkspaceSearcher(
      fakeVectors([
        {
          chunkId: "auth",
          score: 0.9,
          metadata: { ...baseMeta, project_id: "p1", rel_path: "src/auth.ts" },
        },
      ]),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      makeState({
        analyzersByChunk: { auth: meta({ exports: ["authenticate"] }) },
        findSymbolBy: (_pid, sym) => ({
          defs: [],
          refs:
            sym === "authenticate"
              ? [
                  {
                    relPath: "src/login.ts",
                    chunkStartLine: 12,
                    chunkEndLine: 18,
                    chunkId: "login_chunk",
                    kind: "call",
                    projectId: "p1",
                  },
                ]
              : [],
        }),
      }),
    );

    const baseline = await searcher.search({ query: "authenticate" });
    expect(baseline.results.every((r) => r.coverageReason === null)).toBe(true);

    const expanded = await searcher.search({ query: "authenticate", coverage: true });
    const coverageHits = expanded.results.filter((r) => r.coverageReason !== null);
    expect(coverageHits.length).toBe(1);
    expect(coverageHits[0]?.relPath).toBe("src/login.ts");
    expect(coverageHits[0]?.coverageReason).toBe("caller-of:authenticate");
  });

  it("dedupes coverage hits against the original ranked list", async () => {
    const searcher = new WorkspaceSearcher(
      fakeVectors([
        {
          chunkId: "auth",
          score: 0.9,
          metadata: { ...baseMeta, project_id: "p1", rel_path: "src/auth.ts", start_line: 1 },
        },
      ]),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      makeState({
        analyzersByChunk: { auth: meta({ exports: ["authenticate"] }) },
        findSymbolBy: () => ({
          defs: [],
          refs: [
            {
              // Same chunk identity as the original result.
              relPath: "src/auth.ts",
              chunkStartLine: 1,
              chunkEndLine: 5,
              chunkId: "auth",
              kind: "call",
              projectId: "p1",
            },
          ],
        }),
      }),
    );

    const r = await searcher.search({ query: "authenticate", coverage: true });
    const coverageHits = r.results.filter((x) => x.coverageReason !== null);
    expect(coverageHits).toEqual([]);
  });

  it("no-ops when the top hit has no exported symbols", async () => {
    const searcher = new WorkspaceSearcher(
      fakeVectors([
        {
          chunkId: "x",
          score: 0.9,
          metadata: { ...baseMeta, project_id: "p1", rel_path: "src/x.ts" },
        },
      ]),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      makeState({ analyzersByChunk: { x: meta({}) } }),
    );
    const r = await searcher.search({ query: "x", coverage: true });
    expect(r.results.every((x) => x.coverageReason === null)).toBe(true);
  });
});

describe("WorkspaceSearcher snippets from chunk_text (#587)", () => {
  const proj = fakeProject("p1", "demo", "/tmp/demo");
  const vec = (chunkId: string, score: number, relPath: string): VectorMatch => ({
    chunkId,
    score,
    metadata: { ...baseMeta, project_id: "p1", rel_path: relPath },
  });
  const lexHit = (chunkId: string, relPath: string, document: string): LexicalMatch => ({
    chunkId,
    fileId: "f1" as never,
    projectId: proj.id,
    relPath,
    startLine: 1,
    endLine: 5,
    kind: "function",
    symbols: Object.freeze([]),
    document,
    rank: -1,
  });

  function stateWith(
    lexical: ReadonlyArray<LexicalMatch>,
    texts: Record<string, string>,
  ): { state: StateStore; calls: string[][] } {
    const calls: string[][] = [];
    const state = {
      ...fakeState(lexical),
      getChunkDocuments: (ids: ReadonlyArray<string>) => {
        calls.push([...ids]);
        return new Map(ids.flatMap((id) => (texts[id] !== undefined ? [[id, texts[id]]] : [])));
      },
    } as unknown as StateStore;
    return { state, calls };
  }

  it("vector-only hits read chunk_text; lexical hits keep their own text; missing text is empty", async () => {
    const { state, calls } = stateWith([lexHit("both", "both.ts", "lexical body")], {
      vonly: "stored body",
      both: "must not be used",
    });
    const searcher = new WorkspaceSearcher(
      fakeVectors([
        vec("both", 0.9, "both.ts"),
        vec("vonly", 0.8, "v.ts"),
        vec("gone", 0.7, "g.ts"),
      ]),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      state,
    );
    const r = await searcher.search({ query: "foo" });
    const byPath = new Map(r.results.map((x) => [x.relPath, x.snippet]));
    expect(byPath.get("both.ts")).toBe("lexical body");
    expect(byPath.get("v.ts")).toBe("stored body");
    // Out of sync with SQLite: the hit stays, with an empty snippet.
    expect(byPath.get("g.ts")).toBe("");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sort()).toEqual(["gone", "vonly"]);
  });

  it("asks once per search, for at most `limit` ids", async () => {
    const { state, calls } = stateWith([], {});
    const matches = Array.from({ length: 30 }, (_, i) => vec(`c${i}`, 1 - i / 100, `f${i}.ts`));
    const searcher = new WorkspaceSearcher(
      fakeVectors(matches),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      state,
    );
    const r = await searcher.search({ query: "foo", limit: 5 });
    expect(r.results).toHaveLength(5);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.length).toBeLessThanOrEqual(5);
  });
});

describe("WorkspaceSearcher activity (#592)", () => {
  const proj = fakeProject("p1", "demo", "/tmp/demo-activity");

  function searcherWith(touched: Array<[string, string]>): WorkspaceSearcher {
    return new WorkspaceSearcher(
      fakeVectors([]),
      fakeEmbeddings(),
      fakeDiscovery([proj]),
      fakeState([], undefined, [proj]),
      undefined,
      { touch: (id, source) => touched.push([id, source]) },
    );
  }

  it("a search with a path inside an indexed project touches it with source search", async () => {
    const touched: Array<[string, string]> = [];
    const searcher = searcherWith(touched);
    const project = await searcher.search({ query: "foo", path: proj.root });
    expect(project.resolvedScope.mode).toBe("project");
    const subtree = await searcher.search({ query: "foo", path: `${proj.root}/src` });
    expect(subtree.resolvedScope.mode).toBe("subtree");
    expect(touched).toEqual([
      ["p1", "search"],
      ["p1", "search"],
    ]);
  });

  it("a search with no path, or a path outside every project, touches nothing", async () => {
    const touched: Array<[string, string]> = [];
    const searcher = searcherWith(touched);
    await searcher.search({ query: "foo" });
    const outside = await searcher.search({ query: "foo", path: "/tmp/elsewhere-activity" });
    expect(outside.resolvedScope.mode).toBe("all");
    expect(touched).toEqual([]);
  });
});

describe("WorkspaceSearcher lifecycle notices (#593)", () => {
  const sleepy = fakeProject("p1", "sleepy", "/tmp/notice-sleepy");
  const awake = fakeProject("p2", "awake", "/tmp/notice-awake");
  const hit = (chunkId: string, projectIdStr: string): VectorMatch => ({
    chunkId,
    score: 0.9,
    metadata: { ...baseMeta, project_id: projectIdStr },
  });

  function searcherWith(
    vectors: ReadonlyArray<VectorMatch>,
    indexed: ReadonlyArray<FakeIndexedProject>,
    projects: Project[] = [sleepy, awake],
  ): WorkspaceSearcher {
    return new WorkspaceSearcher(
      fakeVectors(vectors),
      fakeEmbeddings(),
      fakeDiscovery(projects),
      fakeState([], undefined, indexed),
    );
  }

  const indexedBoth: ReadonlyArray<FakeIndexedProject> = [
    { ...sleepy, lifecycle: "sleeping" },
    { ...awake, lifecycle: "awake" },
  ];

  it("a scoped search on a sleeping project returns results and one scoped notice", async () => {
    const r = await searcherWith([hit("c1", "p1")], indexedBoth).search({
      query: "foo",
      path: sleepy.root,
    });
    expect(r.results).toHaveLength(1);
    expect(r.lifecycle).toEqual([
      {
        projectId: "p1",
        projectName: "sleepy",
        state: "sleeping",
        op: null,
        since: "2026-11-01T00:00:00.000Z",
        scoped: true,
      },
    ]);
  });

  it("a scoped search on an awake project carries no notice", async () => {
    const r = await searcherWith([hit("c2", "p2")], indexedBoth).search({
      query: "foo",
      path: awake.root,
    });
    expect(r.lifecycle).toEqual([]);
  });

  it("an unscoped search with a hit from a sleeping project returns the hit and one notice", async () => {
    const r = await searcherWith([hit("c1", "p1"), hit("c2", "p2")], indexedBoth).search({
      query: "foo",
    });
    expect(r.results.map((x) => x.projectId).sort()).toEqual(["p1", "p2"]);
    expect(r.lifecycle).toEqual([expect.objectContaining({ projectId: "p1", scoped: false })]);
  });

  it("an unscoped search without such a hit returns no notice", async () => {
    const r = await searcherWith([hit("c2", "p2")], indexedBoth).search({ query: "foo" });
    expect(r.lifecycle).toEqual([]);
  });

  it("a deactivated sleeping project gets no notice", async () => {
    const r = await searcherWith(
      [hit("c1", "p1")],
      [{ ...sleepy, lifecycle: "sleeping", active: false }],
    ).search({ query: "foo" });
    expect(r.results).toHaveLength(1);
    expect(r.lifecycle).toEqual([]);
  });

  it("notices cap at 20, ordered by name", async () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      fakeProject(`s${i}`, `proj-${String(i).padStart(2, "0")}`, `/tmp/notice-many-${i}`),
    );
    const r = await searcherWith(
      many.map((p, i) => hit(`m${i}`, p.id)),
      many.map((p) => ({ ...p, lifecycle: "sleeping" as const })),
      many,
    ).search({ query: "foo", limit: 25 });
    expect(r.results).toHaveLength(25);
    expect(r.lifecycle).toHaveLength(20);
    expect(r.lifecycle.map((n) => n.projectName)).toEqual(many.slice(0, 20).map((p) => p.name));
  });

  it("the snapshot is taken before the activity touch (a wake-on-use flips the row)", async () => {
    let lifecycle: "awake" | "sleeping" = "sleeping";
    const state = fakeState([], undefined, []);
    (state as { listProjects: unknown }).listProjects = () => [
      { ...sleepy, active: true, lifecycle, lifecycleOp: null, lifecycleChangedAt: null },
    ];
    const searcher = new WorkspaceSearcher(
      fakeVectors([hit("c1", "p1")]),
      fakeEmbeddings(),
      fakeDiscovery([sleepy]),
      state,
      undefined,
      {
        touch: () => {
          lifecycle = "awake";
        },
      },
    );
    const r = await searcher.search({ query: "foo", path: sleepy.root });
    expect(r.lifecycle).toEqual([expect.objectContaining({ state: "sleeping", scoped: true })]);
  });
});

describe("WorkspaceSearcher hides archived projects (#594 R14, R15)", () => {
  const restoring = fakeProject("p1", "restoring", "/tmp/hidden-restoring");
  const awake = fakeProject("p2", "awake", "/tmp/hidden-awake");
  const archiving = fakeProject("p3", "archiving", "/tmp/hidden-archiving");
  const vec = (chunkId: string, pid: string): VectorMatch => ({
    chunkId,
    score: 0.9,
    metadata: { ...baseMeta, project_id: pid, rel_path: `src/${chunkId}.ts` },
  });
  const lex = (chunkId: string, pid: string): LexicalMatch => ({
    chunkId,
    fileId: "f1" as never,
    projectId: projectId(pid),
    relPath: `src/${chunkId}.ts`,
    startLine: 1,
    endLine: 5,
    kind: "function",
    symbols: Object.freeze([]),
    document: "foo body",
    rank: -1,
  });

  it("mid-restore (rows present, still archived): no hits from it, one archived notice", async () => {
    const documentsAskedFor: string[][] = [];
    const state = fakeState([lex("l1", "p1"), lex("l2", "p2")], undefined, [
      { ...restoring, lifecycle: "archived", lifecycleOp: "restoring" },
      { ...awake, lifecycle: "awake" },
      { ...archiving, lifecycle: "awake", lifecycleOp: "archiving" },
    ]);
    (state as { getChunkDocuments: unknown }).getChunkDocuments = (ids: string[]) => {
      documentsAskedFor.push([...ids]);
      return new Map<string, string>();
    };
    const searcher = new WorkspaceSearcher(
      fakeVectors([vec("v1", "p1"), vec("v2", "p2"), vec("v3", "p3")]),
      fakeEmbeddings(),
      fakeDiscovery([restoring, awake, archiving]),
      state,
    );
    const r = await searcher.search({ query: "foo" });
    expect(r.results.map((x) => x.projectId).sort()).toEqual(["p2", "p2", "p3"]);
    // Hidden hits are dropped before any text lookup.
    expect(documentsAskedFor.flat().sort()).toEqual(["v2", "v3"]);
    expect(r.lifecycle).toEqual([
      expect.objectContaining({ projectId: "p3", state: "awake", op: "archiving", scoped: false }),
      expect.objectContaining({
        projectId: "p1",
        state: "archived",
        op: "restoring",
        scoped: false,
      }),
    ]);
  });

  it("an archived project with no hits at all still gets an unscoped notice", async () => {
    const searcher = new WorkspaceSearcher(
      fakeVectors([vec("v2", "p2")]),
      fakeEmbeddings(),
      fakeDiscovery([restoring, awake]),
      fakeState([], undefined, [
        { ...restoring, lifecycle: "archived" },
        { ...awake, lifecycle: "awake" },
      ]),
    );
    const r = await searcher.search({ query: "foo" });
    expect(r.lifecycle).toEqual([
      expect.objectContaining({ projectId: "p1", state: "archived", scoped: false }),
    ]);
  });
});
