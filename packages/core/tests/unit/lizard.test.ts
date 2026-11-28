/**
 * Tests for the Lizard adapter (#62). Pure parser / detector — does
 * not require the lizard binary. Indexer integration is exercised by
 * scenarios elsewhere; here we pin the CSV-shape contract.
 */

import { describe, expect, it, vi } from "vitest";
import {
  detectLizard,
  parseLizardCsv,
  parseLizardCsvBatch,
  parseLizardRow,
  splitCsvLine,
} from "../../src/analyzers/lizard.js";
import {
  FIXTURE_FILES,
  RECORDED_TARGETS,
  recordedBatch,
  recordedSingle,
} from "../helpers/analyzer-fixtures.js";

/**
 * Recorded with `lizard --csv "lizard fixture/shapes.ts"` (lizard
 * 1.23.0, #598). The source, three exported TypeScript functions:
 *
 *   export function add(a: number, b: number): number           // line 1
 *   export function joinLabels(items: Map<string, number>,      // line 5
 *                              sep = ", ", quote = '"'): string
 *   export function classify(n: number): string                 // line 17
 *
 * Lizard's TypeScript reader ends each range at the next function's
 * first line, so `add` reads 1-5 although its body closes on line 3.
 */
const LIZARD_1_23_CSV = [
  '4,1,19,2,5,"add@1-5@lizard fixture/shapes.ts","lizard fixture/shapes.ts","add","add ( a , b )",1,5',
  '12,4,95,3,13,"joinLabels@5-17@lizard fixture/shapes.ts","lizard fixture/shapes.ts","joinLabels","joinLabels ( items Map , sep , quote )",5,17',
  '5,4,36,1,5,"classify@17-21@lizard fixture/shapes.ts","lizard fixture/shapes.ts","classify","classify ( n )",17,21',
  "",
].join("\n");

describe("parseLizardCsv", () => {
  it("parses lizard's CSV emit into per-function metrics", () => {
    // Synthetic but matches the shape lizard 1.17 emits.
    const csv = [
      "12,5,80,2,18,src/auth.ts:10-27,src/auth.ts,authenticate",
      "5,2,30,1,8,src/auth.ts:30-37,src/auth.ts,verify",
    ].join("\n");
    const result = parseLizardCsv("src/auth.ts", csv);
    expect(result.file).toBe("src/auth.ts");
    expect(result.functions).toHaveLength(2);
    expect(result.functions[0]).toMatchObject({
      name: "authenticate",
      nloc: 12,
      ccn: 5,
      tokens: 80,
      parameters: 2,
      lineFrom: 10,
      lineTo: 27,
    });
  });

  it("ignores blank lines and comment lines", () => {
    const csv = ["", "# stats summary", "8,3,50,2,12,src/x.ts:1-12,src/x.ts,foo", ""].join("\n");
    expect(parseLizardCsv("src/x.ts", csv).functions).toHaveLength(1);
  });

  it("tolerates short rows (older lizard versions) by skipping them", () => {
    const csv = ["1,2,3"].join("\n");
    expect(parseLizardCsv("src/x.ts", csv).functions).toEqual([]);
  });

  it("skips rows with non-numeric metrics", () => {
    const csv = ["NLOC,CCN,token,PARAM,length,location,filename,name"].join("\n");
    expect(parseLizardCsv("src/x.ts", csv).functions).toEqual([]);
  });

  it("handles location strings without a file prefix", () => {
    const csv = ["6,1,20,0,7,1-7,bare.py,bare"].join("\n");
    const fns = parseLizardCsv("bare.py", csv).functions;
    expect(fns[0]?.lineFrom).toBe(1);
    expect(fns[0]?.lineTo).toBe(7);
  });
});

describe("parseLizardCsv on lizard 1.23+ output (#598)", () => {
  it("parses a recorded lizard 1.23 run into functions", () => {
    const result = parseLizardCsv("lizard fixture/shapes.ts", LIZARD_1_23_CSV);
    expect(result.functions).toEqual([
      { name: "add", nloc: 4, ccn: 1, tokens: 19, parameters: 2, lineFrom: 1, lineTo: 5 },
      { name: "joinLabels", nloc: 12, ccn: 4, tokens: 95, parameters: 3, lineFrom: 5, lineTo: 17 },
      { name: "classify", nloc: 5, ccn: 4, tokens: 36, parameters: 1, lineFrom: 17, lineTo: 21 },
    ]);
  });

  it("keeps the file column intact when the path contains a space", () => {
    const [first] = LIZARD_1_23_CSV.split("\n");
    expect(parseLizardRow(splitCsvLine(first ?? ""))?.file).toBe("lizard fixture/shapes.ts");
  });

  it("reads a long_name with commas and escaped quotes without shifting columns", () => {
    const row =
      '9,3,60,2,11,"fmt@4-14@src/f.cpp","src/f.cpp","fmt","fmt ( const char * sep = "", "" , int n )",4,14';
    const cols = splitCsvLine(row);
    expect(cols).toHaveLength(11);
    expect(cols[8]).toBe('fmt ( const char * sep = ", " , int n )');
    expect(parseLizardRow(cols)).toEqual({
      file: "src/f.cpp",
      metric: { name: "fmt", nloc: 9, ccn: 3, tokens: 60, parameters: 2, lineFrom: 4, lineTo: 14 },
    });
  });

  it("falls back to the name@from-to@file location when start/end columns are missing", () => {
    const cols = splitCsvLine('3,1,10,0,3,"f@7-9@a.ts","a.ts","f","f ( )"');
    expect(parseLizardRow(cols)?.metric).toMatchObject({ lineFrom: 7, lineTo: 9 });
  });

  it("skips a malformed row and keeps the rest", () => {
    const lines = LIZARD_1_23_CSV.split("\n");
    const csv = [
      lines[0],
      '4,x,19,2,5,"bad@1-5@a.ts","a.ts","bad","bad ( )",1,5',
      '"unterminated,1,2',
      lines[2],
    ].join("\n");
    expect(parseLizardCsv("a.ts", csv).functions.map((f) => f.name)).toEqual(["add", "classify"]);
  });

  it("rejects a row with no usable line range", () => {
    expect(parseLizardRow(splitCsvLine('4,1,19,2,5,"nowhere","a.ts","f","f ( )"'))).toBeNull();
  });
});

describe("parseLizardCsvBatch (#591)", () => {
  it("splits a recorded batch run so each file equals its own single-file run", () => {
    const batch = parseLizardCsvBatch(RECORDED_TARGETS, recordedBatch("lizard"));
    expect([...batch.keys()]).toEqual(RECORDED_TARGETS);
    FIXTURE_FILES.forEach((name, i) => {
      const target = RECORDED_TARGETS[i] ?? "";
      const single = parseLizardCsv(target, recordedSingle("lizard", name));
      expect(single.functions.length).toBeGreaterThan(0);
      expect(batch.get(target)).toEqual(single);
      expect(JSON.stringify(batch.get(target))).toBe(JSON.stringify(single));
    });
  });

  it("keeps rows for the path with a space and the path with a comma", () => {
    const batch = parseLizardCsvBatch(RECORDED_TARGETS, recordedBatch("lizard"));
    expect(batch.get("/work/fixture/src/with space.ts")?.functions.map((f) => f.name)).toEqual([
      "greet",
      "(anonymous)",
      "(anonymous)",
    ]);
    expect(batch.get("/work/fixture/src/with,comma.ts")?.functions).toEqual([
      { name: "pick", nloc: 7, ccn: 4, tokens: 51, parameters: 3, lineFrom: 1, lineTo: 8 },
      { name: "run", nloc: 3, ccn: 1, tokens: 15, parameters: 1, lineFrom: 8, lineTo: 10 },
    ]);
  });

  it("maps a target with no rows to an empty function list", () => {
    const extra = "/work/fixture/src/notes.md";
    const batch = parseLizardCsvBatch([...RECORDED_TARGETS, extra], recordedBatch("lizard"));
    expect(batch.get(extra)).toEqual({ file: extra, functions: [] });
  });

  it("drops rows for paths outside the target set", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const [alpha] = RECORDED_TARGETS;
      const batch = parseLizardCsvBatch([alpha ?? ""], recordedBatch("lizard"));
      expect([...batch.keys()]).toEqual([alpha]);
      expect(batch.get(alpha ?? "")?.functions.map((f) => f.name)).toEqual(["add", "classify"]);
      expect(errors).toHaveBeenCalledTimes(1);
      expect(String(errors.mock.calls[0]?.[0])).toContain("dropped 5 result(s)");
    } finally {
      errors.mockRestore();
    }
  });

  it("matches targets after path normalisation", () => {
    const batch = parseLizardCsvBatch(
      ["/work/fixture/./src/alpha.ts"],
      '4,1,19,2,5,"add@1-5@/work/fixture/src/alpha.ts","/work/fixture/src/alpha.ts","add","add ( a , b )",1,5\n',
    );
    expect(batch.get("/work/fixture/./src/alpha.ts")?.functions).toHaveLength(1);
  });
});

describe("detectLizard", () => {
  it("returns null when the configured command is not on PATH", async () => {
    // Made-up binary name; the test is hermetic.
    const found = await detectLizard("definitely-not-installed-loctx-lizard-9b7d2");
    expect(found).toBeNull();
  });
});
