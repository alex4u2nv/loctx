/**
 * Project lifecycle on /projects (#596) against the live daemon and the
 * fake embedding provider. Drives the "napper" fixture project through
 * sleep → wake, wake-on-scoped-search, archive → restore and pin.
 *
 * The e2e daemon runs `--no-watch`, so an awake project reads `ready`
 * (no watcher) rather than `active`, and there is no watcher to check;
 * the lifecycle state comes from `/api/projects`. Suggestions are
 * covered by the route unit tests: this daemon cannot age a project by
 * days.
 */

import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";

test.describe.configure({ mode: "serial" });

const NAPPER = "/tmp/loctx-pw-fixture/napper";

interface Row {
  readonly name: string;
  readonly health: string;
  readonly chunks: number;
  readonly lifecycle: {
    readonly state: string;
    readonly op: string | null;
    readonly pinned: boolean;
    readonly lastResult: {
      readonly ok: boolean;
      readonly verb: string;
      readonly reindexed: number | null;
    } | null;
  } | null;
}

async function napperRow(request: APIRequestContext): Promise<Row> {
  const res = await request.get("/api/projects");
  expect(res.ok()).toBe(true);
  const body = (await res.json()) as { active: Row[] };
  const row = body.active.find((r) => r.name === "napper");
  if (row === undefined) throw new Error("napper is not listed as active");
  return row;
}

function row(page: Page): Locator {
  return page.getByRole("row").filter({ hasText: "napper" }).first();
}

async function choose(page: Page, label: string): Promise<void> {
  await row(page).getByRole("button", { name: "more actions" }).click();
  await page.getByRole("menuitem", { name: label, exact: true }).click();
}

function badge(page: Page, label: string): Locator {
  return row(page).locator(".dot").getByText(label, { exact: true });
}

test.beforeEach(async ({ page }) => {
  // Tall viewport: the overflow menu closes on any scroll.
  await page.setViewportSize({ width: 1400, height: 1800 });
});

test("sleep then wake from the overflow menu", async ({ page, request }) => {
  await page.goto("/projects");
  await expect(badge(page, "ready")).toBeVisible();

  await choose(page, "sleep");
  await expect(badge(page, "sleeping")).toBeVisible();
  expect((await napperRow(request)).lifecycle?.state).toBe("sleeping");
  // A sleeping row offers wake, not sleep.
  await row(page).getByRole("button", { name: "more actions" }).click();
  await expect(page.getByRole("menuitem", { name: "sleep", exact: true })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "wake", exact: true }).click();

  await expect(badge(page, "ready")).toBeVisible({ timeout: 10_000 });
  const after = await napperRow(request);
  expect(after.lifecycle).toMatchObject({ state: "awake", op: null });
  expect(after.lifecycle?.lastResult).toMatchObject({ ok: true, verb: "wake" });
});

test("a scoped search shows the notice and wakes the project", async ({ page, request }) => {
  const slept = await request.post("/api/projects/sleep", { data: { path: NAPPER } });
  expect(slept.status()).toBe(200);

  await page.goto(`/search?q=hammock+siesta&path=${encodeURIComponent(NAPPER)}`);
  await page.getByRole("main").getByRole("button", { name: "Search" }).click();
  await expect(page.getByText(/napper is asleep; waking it now\./)).toBeVisible();

  await expect
    .poll(async () => (await napperRow(request)).lifecycle?.state, { timeout: 10_000 })
    .toBe("awake");
});

test("archive (confirmed) then restore, with no re-embedding", async ({ page, request }) => {
  await page.goto("/projects");
  await choose(page, "archive");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Archive napper?")).toBeVisible();
  await expect(dialog.getByText(/brings it back without re-embedding/)).toBeVisible();
  await dialog.getByRole("button", { name: "Archive" }).click();

  await expect(badge(page, "archived")).toBeVisible({ timeout: 15_000 });
  await expect(row(page).getByText(/archived · \d+ (B|KB) · 1 files/)).toBeVisible();
  await expect(row(page).getByText(/^0 chunks/)).toBeVisible();

  await choose(page, "restore");
  await expect(badge(page, "ready")).toBeVisible({ timeout: 15_000 });
  const restored = await napperRow(request);
  expect(restored.lifecycle).toMatchObject({ state: "awake", op: null });
  expect(restored.lifecycle?.lastResult).toMatchObject({ ok: true, verb: "restore", reindexed: 0 });
  expect(restored.chunks).toBeGreaterThan(0);

  await page.goto(`/search?q=hammock+siesta&path=${encodeURIComponent(NAPPER)}`);
  await page.getByRole("main").getByRole("button", { name: "Search" }).click();
  await expect(page.getByText("src/hammock.ts").first()).toBeVisible();
});

test("pin shows the glyph and offers unpin; unpin removes it", async ({ page, request }) => {
  await page.goto("/projects");
  await expect(row(page).getByTestId("pin-mark")).toHaveCount(0);
  await choose(page, "pin");
  await expect(row(page).getByTestId("pin-mark")).toBeVisible();
  expect((await napperRow(request)).lifecycle?.pinned).toBe(true);

  await choose(page, "unpin");
  await expect(row(page).getByTestId("pin-mark")).toHaveCount(0);
  expect((await napperRow(request)).lifecycle?.pinned).toBe(false);
});

test("the policy line links to the Config page's lifecycle section", async ({ page }) => {
  await page.goto("/projects");
  await page.getByRole("link", { name: /^lifecycle (off|suggest|auto)$/ }).click();
  await expect(page).toHaveURL(/\/config#cfg-lifecycle$/);
  await expect(page.locator("#cfg-lifecycle")).toBeInViewport();
});

// ---- #616: an orphan whose folder was deleted ("drifter") ---------------

interface OrphanRowView {
  readonly name: string;
  readonly chunks: number;
  readonly rootExists: boolean;
  readonly lifecycle: {
    readonly state: string;
    readonly suggestion: { readonly verb: string; readonly reason: string } | null;
    readonly lastResult: {
      readonly ok: boolean;
      readonly verb: string;
      readonly reindexed: number | null;
      readonly warnings?: ReadonlyArray<string>;
    } | null;
  } | null;
}

async function drifterRow(request: APIRequestContext): Promise<OrphanRowView> {
  const res = await request.get("/api/projects");
  expect(res.ok()).toBe(true);
  const body = (await res.json()) as { orphaned: OrphanRowView[] };
  const found = body.orphaned.find((r) => r.name === "drifter");
  if (found === undefined) throw new Error("drifter is not listed as orphaned");
  return found;
}

function drifter(page: Page): Locator {
  return page.getByRole("row").filter({ hasText: "drifter" }).first();
}

test("a missing folder: marker, archive suggestion, archive then restore from the index", async ({
  page,
  request,
}) => {
  const listed = await drifterRow(request);
  expect(listed.rootExists).toBe(false);
  await expect
    .poll(async () => (await drifterRow(request)).lifecycle?.suggestion, { timeout: 10_000 })
    .toEqual(expect.objectContaining({ verb: "archive", reason: "folder-missing" }));

  await page.goto("/projects");
  await expect(drifter(page).getByTestId("folder-missing")).toHaveText("folder missing");
  await expect(page.getByRole("button", { name: "archive drifter" })).toBeVisible();
  // Sleeping a missing folder frees nothing: not offered.
  await drifter(page).getByRole("button", { name: "more actions" }).click();
  await expect(page.getByRole("menuitem", { name: "sleep", exact: true })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "archive", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Archive" }).click();

  await expect(drifter(page).locator(".dot").getByText("archived", { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  // Archived: the suggestion is gone.
  await expect(page.getByRole("button", { name: "archive drifter" })).toHaveCount(0);

  await drifter(page).getByRole("button", { name: "more actions" }).click();
  await page.getByRole("menuitem", { name: "restore", exact: true }).click();
  await expect
    .poll(async () => (await drifterRow(request)).lifecycle?.state, { timeout: 15_000 })
    .toBe("awake");
  const restored = await drifterRow(request);
  expect(restored.chunks).toBeGreaterThan(0);
  expect(restored.lifecycle?.lastResult).toMatchObject({
    ok: true,
    verb: "restore",
    reindexed: null,
  });
  expect(restored.lifecycle?.lastResult?.warnings?.[0]).toMatch(/^folder missing: /);
  await expect(drifter(page).getByTestId("folder-missing")).toBeVisible();
});
