/**
 * Stat fast path (#585): a `trustStat` pass skips files whose size and
 * mtime match their file row without reading them, so an idle daemon's
 * periodic reconcile stops re-hashing the whole workspace.
 *
 * "Did not read the file" is asserted through behavior rather than an
 * fs spy (ESM builtins can't be spied on): a same-size edit with the
 * mtime restored is invisible to a stat check and visible to a hash
 * check, so whether it is picked up tells us which one ran.
 */

import { statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Reconciler } from "../../src/indexing/reconciler.js";
import { auditFtsIntegrity } from "../helpers/fts.js";
import { type IndexerFixture, makeIndexerFixture } from "../helpers/indexer-fixture.js";

// #610 R5: FTS integrity check after every chunks_fts write in this file.
let stopFtsAudit: () => void;
beforeAll(async () => {
  stopFtsAudit = await auditFtsIntegrity();
});
afterAll(() => stopFtsAudit());

let f: IndexerFixture;
let filePath: string;

const ORIGINAL = "export const answer = 41;\n";
const SAME_SIZE_EDIT = "export const answer = 42;\n";
const PINNED_MTIME = new Date("2026-01-01T00:00:00.000Z");

beforeEach(async () => {
  f = await makeIndexerFixture("loctx-statfast-");
  filePath = join(f.projectRoot, "src", "answer.ts");
  writeFileSync(filePath, ORIGINAL);
  // Pin a whole-second mtime: utimes() takes millisecond Dates, so the
  // sub-millisecond mtime a fresh write gets could not be restored
  // exactly by editPreservingStat().
  utimesSync(filePath, PINNED_MTIME, PINNED_MTIME);
});

afterEach(() => {
  f.cleanup();
});

/** Rewrite the file with same-length content and put its mtime back. */
function editPreservingStat(): void {
  const { atime, mtime } = statSync(filePath);
  writeFileSync(filePath, SAME_SIZE_EDIT);
  utimesSync(filePath, atime, mtime);
}

describe("indexer stat fast path (#585)", () => {
  it("records the pre-read size and mtime on the file row", async () => {
    const project = f.project();
    await f.indexer.indexProject(project);
    const stat = statSync(filePath);
    const row = f.state.getFile(project.id, "src/answer.ts");
    expect(row?.size).toBe(stat.size);
    expect(row?.mtime).toBeCloseTo(stat.mtimeMs / 1000, 6);
  });

  it("trustStat skips a file with unchanged size + mtime without hashing it", async () => {
    const project = f.project();
    await f.indexer.indexProject(project);
    const before = f.state.getFile(project.id, "src/answer.ts")?.contentSha;
    editPreservingStat();

    const summary = await f.indexer.indexProject(project, { trustStat: true });

    expect(summary.indexed).toBe(0);
    expect(f.state.getFile(project.id, "src/answer.ts")?.contentSha).toBe(before);
  });

  it("a hashing pass still catches the same-size, same-mtime edit", async () => {
    const project = f.project();
    await f.indexer.indexProject(project);
    const before = f.state.getFile(project.id, "src/answer.ts")?.contentSha;
    editPreservingStat();

    const summary = await f.indexer.indexProject(project);

    expect(summary.indexed).toBe(1);
    expect(f.state.getFile(project.id, "src/answer.ts")?.contentSha).not.toBe(before);
  });

  it("trustStat falls through to the hash when mtime moved", async () => {
    const project = f.project();
    await f.indexer.indexProject(project);
    const { atime, mtime } = statSync(filePath);
    writeFileSync(filePath, SAME_SIZE_EDIT);
    utimesSync(filePath, atime, new Date(mtime.getTime() + 5_000));

    const summary = await f.indexer.indexProject(project, { trustStat: true });

    expect(summary.indexed).toBe(1);
  });

  it("trustStat falls through to the hash when size changed", async () => {
    const project = f.project();
    await f.indexer.indexProject(project);
    const { atime, mtime } = statSync(filePath);
    writeFileSync(filePath, "export const answer = 4200;\n");
    utimesSync(filePath, atime, mtime);

    const summary = await f.indexer.indexProject(project, { trustStat: true });

    expect(summary.indexed).toBe(1);
  });

  it("trustStat does not skip a file that was never indexed", async () => {
    const summary = await f.indexer.indexProject(f.project(), { trustStat: true });
    expect(summary.indexed).toBe(1);
  });

  it("the reconciler forwards trustStat to the index pass", async () => {
    const project = f.project();
    const reconciler = new Reconciler(f.state, f.indexer);
    await reconciler.reconcileProject(project);
    editPreservingStat();

    expect((await reconciler.reconcileProject(project, { trustStat: true })).reindexed).toBe(0);
    expect((await reconciler.reconcileAll([project], { trustStat: true }))[0]?.reindexed).toBe(0);
    expect((await reconciler.reconcileProject(project)).reindexed).toBe(1);
  });
});
