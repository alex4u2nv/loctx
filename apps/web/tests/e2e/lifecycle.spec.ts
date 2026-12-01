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

// ---- #616: projects whose folder was deleted ("drifter", "castaway") -----

interface OrphanRowView {
  readonly name: string;
  readonly chunks: number;
  readonly rootExists: boolean;
  readonly root: string;
  readonly lifecycle: {
    readonly state: string;
    readonly op: string | null;
    readonly lastResult: {
      readonly ok: boolean;
      readonly verb: string;
      readonly reindexed: number | null;
      readonly warnings?: ReadonlyArray<string>;
    } | null;
  } | null;
}

async function orphanRow(request: APIRequestContext, name: string): Promise<OrphanRowView | null> {
  const res = await request.get("/api/projects");
  expect(res.ok()).toBe(true);
  const body = (await res.json()) as { orphaned: OrphanRowView[] };
  return body.orphaned.find((r) => r.name === name) ?? null;
}

async function stateOf(request: APIRequestContext, name: string): Promise<string | null> {
  return (await orphanRow(request, name))?.lifecycle?.state ?? null;
}

function orphan(page: Page, name: string): Locator {
  return page.getByRole("row").filter({ hasText: name }).first();
}

test("a missing folder: marker, grouped cleanup line, archive then restore from the index", async ({
  page,
  request,
}) => {
  expect((await orphanRow(request, "drifter"))?.rootExists).toBe(false);

  await page.goto("/projects");
  await expect(orphan(page, "drifter").getByTestId("folder-missing")).toHaveText("folder missing");
  // Two folders are missing: one grouped line with the policy state.
  const group = page.getByTestId("cleanup-missing");
  await expect(group).toContainText("2 projects' folders are missing");
  await expect(group).toContainText(/archives automatically in \d+ min/);
  await expect(group.getByRole("button", { name: "Archive all" })).toBeVisible();
  // Sleeping a missing folder frees nothing: not offered.
  await orphan(page, "drifter").getByRole("button", { name: "more actions" }).click();
  await expect(page.getByRole("menuitem", { name: "sleep", exact: true })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "archive", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Archive" }).click();

  await expect(
    orphan(page, "drifter").locator(".dot").getByText("archived", { exact: true }),
  ).toBeVisible({ timeout: 15_000 });

  await orphan(page, "drifter").getByRole("button", { name: "more actions" }).click();
  await page.getByRole("menuitem", { name: "restore", exact: true }).click();
  await expect.poll(() => stateOf(request, "drifter"), { timeout: 15_000 }).toBe("awake");
  const restored = await orphanRow(request, "drifter");
  expect(restored?.chunks).toBeGreaterThan(0);
  expect(restored?.lifecycle?.lastResult).toMatchObject({
    ok: true,
    verb: "restore",
    reindexed: null,
  });
  expect(restored?.lifecycle?.lastResult?.warnings?.[0]).toMatch(/^folder missing: /);
});

test("dashboard cleanup card: Archive all archives both missing folders after one confirm", async ({
  page,
  request,
}) => {
  await page.goto("/");
  const card = page.getByTestId("dashboard-cleanup");
  await expect(card).toBeVisible();
  await expect(card.getByTestId("cleanup-missing")).toContainText(
    "2 projects' folders are missing",
  );
  await expect(card.getByRole("link", { name: "lifecycle settings" })).toBeVisible();
  await card.getByRole("button", { name: "Archive all" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Archive 2 projects?")).toBeVisible();
  await expect(dialog.getByText(/castaway/)).toBeVisible();
  await expect(dialog.getByText(/without re-embedding/)).toBeVisible();
  await dialog.getByRole("button", { name: "Archive all" }).click();

  await expect(card.getByTestId("cleanup-progress")).toContainText(/Archived 2 of 2\./, {
    timeout: 20_000,
  });
  expect(await stateOf(request, "drifter")).toBe("archived");
  expect(await stateOf(request, "castaway")).toBe("archived");
  // Nothing left to archive: the button is gone, Delete all stays.
  await expect(card.getByRole("button", { name: "Archive all" })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Delete all" })).toBeVisible();
});

test("automatic archive: with missing_grace_minutes 0 the next tick archives a restored-but-missing project", async ({
  request,
}) => {
  // Bring castaway back into the live index (its folder stays missing)...
  // The recorded root is canonical (macOS /tmp is /private/tmp).
  const root = (await orphanRow(request, "castaway"))?.root ?? "";
  const restore = await request.post("/api/projects/restore", { data: { path: root } });
  expect(restore.status()).toBe(202);
  await expect.poll(() => stateOf(request, "castaway"), { timeout: 15_000 }).toBe("awake");
  // ...then drop the grace to 0: the lifecycle tick (LOCTX_LIFECYCLE_TICK_MS)
  // archives it with no manual call, in suggest mode.
  const write = await request.post("/api/config/write", {
    data: { patch: { "lifecycle.missingGraceMinutes": 0 } },
  });
  expect(write.ok()).toBe(true);
  try {
    await expect.poll(() => stateOf(request, "castaway"), { timeout: 20_000 }).toBe("archived");
  } finally {
    await request.post("/api/config/write", {
      data: { patch: { "lifecycle.missingGraceMinutes": 60 } },
    });
  }
});
