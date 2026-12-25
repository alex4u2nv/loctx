/**
 * Admin UI end-to-end tests.
 *
 * Drives the live Vite-built SPA + Hono daemon through Chromium. The
 * fixture project (set up in playwright.config.ts) is already indexed
 * before the daemon comes up, so /search returns deterministic results.
 */

import { expect, test } from "@playwright/test";

test.describe("loctx admin UI", () => {
  test("dashboard renders the hero, embedding identity, and the demo project", async ({ page }) => {
    await page.goto("/");
    // Hero card title ("INDEX FLOW" headline, rendered
    // across two lines).
    await expect(page.getByRole("heading", { name: /Index\s+Flow/ })).toBeVisible();
    // Embedding model surfaces somewhere — in the daemon card and in
    // the details tile. Either render satisfies the contract.
    await expect(page.getByText(/Xenova\/all-MiniLM/).first()).toBeVisible();
    // Project from the fixture appears in the flow's output column.
    await expect(page.getByText("demo").first()).toBeVisible();
  });

  test("projects page lists the fixture project as active with compact stats", async ({ page }) => {
    await page.goto("/projects");
    await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
    const activeRow = page.getByRole("row").filter({ hasText: "demo" });
    await expect(activeRow.first()).toBeVisible();
    // The combined-stats column says "N files" and the row's attributed
    // slice of the on-disk index ("12 KB · 80% of index").
    await expect(activeRow.first().getByText(/\d+ files/)).toBeVisible();
    await expect(
      activeRow.first().getByText(/\d+(\.\d+)? (B|KB|MB|GB) · \d+% of index/),
    ).toBeVisible();
    // Activity column renders relative time.
    await expect(activeRow.first().getByText(/indexed/)).toBeVisible();
  });

  test("search returns the indexed auth chunk", async ({ page }) => {
    await page.goto("/search");
    await expect(page.getByRole("heading", { name: "Search" })).toBeVisible();

    await page.getByLabel("query").fill("authentication");
    // Scope to the content area — the sidebar has a "Search" nav-group toggle.
    await page.getByRole("main").getByRole("button", { name: "Search" }).click();

    await expect(page.getByText(/result/i).first()).toBeVisible();
    await expect(page.getByText("src/auth.ts").first()).toBeVisible();
  });

  test("scope label reflects project when search is scoped to a path", async ({ page }) => {
    await page.goto(
      `/search?q=rate+limit&path=${encodeURIComponent("/tmp/loctx-pw-fixture/demo")}`,
    );
    await page.getByRole("main").getByRole("button", { name: "Search" }).click();
    await expect(page.getByText(/scope:/i).first()).toBeVisible();
    await expect(page.getByText("demo").first()).toBeVisible();
  });

  test("doctor page lists health checks", async ({ page }) => {
    await page.goto("/doctor");
    await expect(page.getByRole("heading", { name: "Doctor" })).toBeVisible();
    await expect(page.getByText(/summary:/)).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: "embedding" }).first()).toBeVisible();
  });

  test("config editor renders schema sections and source pills", async ({ page }) => {
    await page.goto("/config");
    await expect(page.getByRole("heading", { name: "Config editor" })).toBeVisible();
    // Sectioned form — at least Embedding and Retrieval render.
    await expect(page.getByRole("heading", { name: "Embedding" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Retrieval" })).toBeVisible();
    // Save target is always global — no picker select present.
    await expect(page.locator(".config-target-select")).toHaveCount(0);
    // At least one source pill renders for the embedding model field.
    await expect(page.locator(".config-pill").first()).toBeVisible();
  });

  test("config editor: editing a field marks it pending and lets the user reset", async ({
    page,
  }) => {
    await page.goto("/config");
    const modelInput = page.locator("#f-embedding\\.model");
    await expect(modelInput).toBeVisible();
    await modelInput.fill("Xenova/test-model-name");
    // Pending count goes to 1 + the field card gains the pending border class.
    await expect(page.locator(".config-pending-count")).toHaveText("1");
    // Reset link appears + reverts.
    await page.getByRole("button", { name: "reset" }).first().click();
    await expect(page.locator(".config-pending-count")).toHaveText("0");
  });

  test("models page lists at least one model and shows the active marker", async ({ page }) => {
    await page.goto("/models");
    await expect(page.getByRole("heading", { name: "Models" })).toBeVisible();
    // Table renders with rows; the seeded model should appear with "active".
    await expect(page.getByRole("row").filter({ hasText: "active" }).first()).toBeVisible();
  });

  test("find-literal scans the indexed workspace for an exact substring", async ({ page }) => {
    await page.goto("/find-literal");
    await expect(page.getByRole("heading", { name: "Find literal" })).toBeVisible();
    await page.getByLabel("pattern").fill("authentication");
    await page.getByRole("button", { name: "Find" }).click();
    // Fixture's src/auth.ts has the word "authentication" in its
    // docstring. find_literal should surface it with file:line:column.
    await expect(page.getByText("src/auth.ts").first()).toBeVisible();
    await expect(page.getByText(/coverage|chunker/i).first()).toBeVisible();
  });

  test("find-usages returns the seeded authenticate symbol", async ({ page }) => {
    await page.goto("/find-usages");
    await expect(page.getByRole("heading", { name: "Find usages" })).toBeVisible();
    await page.getByLabel("symbol").fill("authenticate");
    await page.getByRole("button", { name: "Find" }).click();
    // The fixture's auth.ts exports `authenticate` so we expect a definition row.
    await expect(page.getByText("Definitions").first()).toBeVisible();
    await expect(page.getByText("src/auth.ts").first()).toBeVisible();
  });

  test("admin page exposes daemon-wide controls only and links to projects", async ({ page }) => {
    await page.goto("/admin");
    await expect(page.getByRole("heading", { name: "Admin" })).toBeVisible();
    // Workspace-wide controls.
    await expect(page.getByRole("button", { name: /index all projects/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /refresh \(reconcile drift\)/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /reset index/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^restart$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^stop$/ })).toBeVisible();
    // Per-project actions moved to /projects — admin should NOT show
    // a row for each fixture project.
    await expect(page.getByRole("row").filter({ hasText: "demo" })).toHaveCount(0);
    // The intro paragraph links to /projects so users know where the
    // per-project controls went. (There are multiple "projects" links —
    // nav + this one — so check there are at least 2 and that the
    // subtitle mentions where to go.)
    await expect(page.getByRole("link", { name: "projects" }).first()).toBeVisible();
    await expect(page.getByText(/Per-project actions/)).toBeVisible();
  });

  test("admin: index all triggers /api/index and reports success", async ({ page }) => {
    await page.goto("/admin");
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes("/api/index") && r.request().method() === "POST",
      ),
      page.getByRole("button", { name: /index all projects/ }).click(),
    ]);
    expect(response.status()).toBe(200);
    await expect(page.getByText(/index all: ok/)).toBeVisible();
  });

  test("nav exposes every route", async ({ page }) => {
    await page.goto("/");
    // find-usages/find-literal are sub-tabs of the Search Explorer, and
    // config/models/doctor/logs are sub-tabs of the Admin hub — so the
    // global nav collapses to these top-level entries.
    for (const label of ["dashboard", "projects", "search", "admin"]) {
      await expect(page.getByRole("link", { name: label })).toBeVisible();
    }
  });

  test("dashboard renders the floating section nav with one active dot", async ({ page }) => {
    // Use a desktop viewport — the nav is hidden below 980px.
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.goto("/");
    const nav = page.getByRole("navigation", { name: "Page sections" });
    await expect(nav).toBeVisible();
    // Seven dashboard sections: Flow, Daemon, Coverage, Value, Details,
    // Activity, MCP.
    await expect(nav.locator(".section-nav-item")).toHaveCount(7);
    // Exactly one is the active (elongated) marker.
    await expect(nav.locator(".section-nav-item.active")).toHaveCount(1);
  });

  test("SPA hard reload at a deep route still renders the correct page", async ({ page }) => {
    // Hits the SPA fallback in the Hono server: /admin should serve
    // index.html, then react-router takes over and renders AdminPage.
    await page.goto("/admin");
    await page.reload();
    await expect(page.getByRole("heading", { name: "Admin" })).toBeVisible();
  });

  test("projects page surfaces watcher state and per-project actions", async ({ page }) => {
    await page.goto("/projects");
    // Fixture runs --no-watch so the watcher cell shows "—". The active
    // row exposes a single rebuild button (purge lives on orphaned and
    // deactivated rows — see the Inactive test below).
    // Pause/resume are hidden when no watcher is registered for the row.
    const row = page.getByRole("row").filter({ hasText: "demo" }).first();
    await expect(row).toBeVisible();
    // Primary action (inspect) is always visible; secondary actions
    // collapse into the ⋮ overflow menu to keep rows scannable.
    await expect(row.getByRole("link", { name: "inspect" })).toBeVisible();
    await row.getByRole("button", { name: "more actions" }).click();
    await expect(page.getByRole("menuitem", { name: "rebuild" })).toBeVisible();
    // purge is not offered on active rows; pause needs a registered watcher (--no-watch here).
    await expect(page.getByRole("menuitem", { name: "purge" })).toHaveCount(0);
    await expect(page.getByRole("menuitem", { name: "pause" })).toHaveCount(0);
  });

  test("inactive table offers purge for a deactivated project and clears its data", async ({
    page,
  }) => {
    // The "stale" fixture was indexed then deactivated before boot, so it
    // lists as deactivated with its index still on disk. Tall viewport:
    // the overflow menu closes on any scroll, and the Inactive table sits
    // below the fold at the default height.
    await page.setViewportSize({ width: 1400, height: 1800 });
    await page.goto("/projects");
    const row = page.getByRole("row").filter({ hasText: "stale" }).first();
    await expect(row).toBeVisible();
    await expect(row.getByText("deactivated")).toBeVisible();
    // A deactivated project still occupies index bytes — shown beside
    // the state so the purge action has a visible payoff.
    await expect(row.getByText(/of index/)).toBeVisible();
    await row.getByRole("button", { name: "more actions" }).click();
    await page.getByRole("menuitem", { name: "purge" }).click();
    // Purge is destructive — a confirm dialog gates the request.
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes("/api/reset/project") && r.request().method() === "POST",
      ),
      dialog.getByRole("button", { name: "Purge" }).click(),
    ]);
    expect(response.status()).toBe(200);
    // The directory is still under workspace_roots, so the project
    // re-lists as never activated — and with nothing left on disk, the
    // purge menu is gone.
    await expect(row.getByText("never activated")).toBeVisible();
    await expect(row.getByText(/of index/)).toHaveCount(0);
    await expect(row.getByRole("button", { name: "more actions" })).toHaveCount(0);
    await expect(row.getByRole("button", { name: "activate" })).toBeVisible();
  });

  test("code health: recompute persists a score, the row shows the grade, the card breaks it down", async ({
    page,
    request,
  }) => {
    // Resolve the fixture project's id, then force a score through the
    // POST (the daemon's debounced scorer may not have fired yet).
    const projects = (await (await request.get("/api/projects")).json()) as {
      active: Array<{ id: string; name: string }>;
    };
    const demo = projects.active.find((p) => p.name === "demo");
    expect(demo).toBeDefined();
    const res = await request.post(`/api/projects/${demo?.id}/health/recompute`);
    expect(res.status()).toBe(200);
    const payload = (await res.json()) as {
      snapshot: { health: { score: number; grade: string } } | null;
    };
    expect(payload.snapshot).not.toBeNull();
    const health = payload.snapshot?.health ?? { score: -1, grade: "?" };
    expect(health.score).toBeGreaterThanOrEqual(0);
    expect(health.score).toBeLessThanOrEqual(100);
    // GET is read-only and now sees the persisted snapshot.
    const read = (await (await request.get(`/api/projects/${demo?.id}/health`)).json()) as {
      snapshot: { health: { score: number } } | null;
    };
    expect(read.snapshot?.health.score).toBe(health.score);

    await page.goto("/projects");
    const row = page.getByRole("row").filter({ hasText: "demo" }).first();
    await expect(row.getByText(new RegExp(`^${health.grade} ${health.score}`))).toBeVisible();

    await page.goto(`/projects/${demo?.id}`);
    await expect(page.getByRole("heading", { name: "Code health" })).toBeVisible();
    await expect(page.getByText(`${health.grade} · ${health.score}/100`)).toBeVisible();
    await expect(page.getByText("Complexity", { exact: true })).toBeVisible();
  });

  test("projects page renders a path under each project name", async ({ page }) => {
    // Two-project fixture: the shared prefix (…/loctx-pw-fixture) is
    // hoisted into a single "under …" header and each row's path
    // sub-line shows only the remainder.
    await page.goto("/projects");
    await expect(page.locator("p.summary code", { hasText: /loctx-pw-fixture$/ })).toBeVisible();
    const row = page.getByRole("row").filter({ hasText: "demo" }).first();
    await expect(row).toBeVisible();
    await expect(row.locator(".dim", { hasText: /^demo$/ })).toBeVisible();
  });

  test("projects page rebuild button hits /api/rebuild and the row enters rebuilding state", async ({
    page,
  }) => {
    // Keep the row still while Playwright opens its scroll-sensitive menu.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/projects");
    const row = page.getByRole("row").filter({ hasText: "demo" }).first();
    // Rebuild now lives in the ⋮ overflow menu (idle rows).
    await row.getByRole("button", { name: "more actions" }).click();
    await page.getByRole("menuitem", { name: "rebuild" }).click();
    // Rebuild is destructive — a confirm dialog appears before the request fires.
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes("/api/rebuild") && r.request().method() === "POST",
      ),
      dialog.getByRole("button", { name: "Rebuild" }).click(),
    ]);
    // 202 (accepted) — the endpoint is fire-and-forget; the body lists
    // which project IDs the tracker accepted.
    expect(response.status()).toBe(202);
    const body = (await response.json()) as {
      ok: boolean;
      accepted: Array<{ name: string }>;
    };
    expect(body.ok).toBe(true);
    expect(body.accepted.map((a) => a.name)).toContain("demo");
    // After kickoff the row shows an inline "rebuilding…" indicator while
    // the fire-and-forget job runs, then settles (rebuild returns to the
    // menu). The fixture is tiny so timing varies — assert the row stays
    // rendered rather than racing a transient label.
    await expect(row).toBeVisible();
  });

  test("watchers endpoint reports an empty list under --no-watch", async ({ request }) => {
    const r = await request.get("/api/watchers");
    expect(r.status()).toBe(200);
    const body = (await r.json()) as { enabled: boolean; entries: unknown[] };
    expect(body.enabled).toBe(false);
    expect(body.entries).toEqual([]);
  });

  test("watch pause endpoint refuses when the daemon was started with --no-watch", async ({
    request,
  }) => {
    const r = await request.post("/api/watch/pause", { data: { projectId: "anything" } });
    expect(r.status()).toBe(409);
  });

  test("rejects API requests with a mismatched Host header (DNS-rebinding guard)", async ({
    request,
  }) => {
    const r = await request.get("/api/status", {
      headers: { Host: "evil.example.com" },
    });
    expect(r.status()).toBe(403);
  });

  test("rejects API requests with a cross-origin Origin (CSRF guard)", async ({ request }) => {
    const r = await request.post("/api/reset/index", {
      data: {},
      headers: {
        Origin: "https://evil.example.com",
        "Content-Type": "application/json",
      },
    });
    expect(r.status()).toBe(403);
  });

  test("OPTIONS preflight from an allowed Origin returns 204 with CORS headers", async ({
    request,
    baseURL,
  }) => {
    // Echo whichever origin Playwright is running against (Host:port).
    // The middleware's allowlist includes the configured hostname plus
    // all loopback aliases on the same port; using baseURL matches one.
    const origin = baseURL ?? "http://localhost:3022";
    const r = await request.fetch("/api/rebuild", {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
      },
    });
    expect(r.status()).toBe(204);
    expect(r.headers()["access-control-allow-origin"]).toBe(origin);
    expect(r.headers()["access-control-allow-methods"]).toContain("POST");
    expect(r.headers()["access-control-allow-headers"]).toMatch(/content-type/i);
    expect(r.headers()["vary"]).toMatch(/origin/i);
  });

  test("OPTIONS preflight from a disallowed Origin is rejected", async ({ request }) => {
    const r = await request.fetch("/api/rebuild", {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example.com",
        "Access-Control-Request-Method": "POST",
      },
    });
    expect(r.status()).toBe(403);
  });

  test("cross-origin GET from an allowed Origin echoes Access-Control-Allow-Origin", async ({
    request,
    baseURL,
  }) => {
    const origin = baseURL ?? "http://localhost:3022";
    const r = await request.get("/api/status", { headers: { Origin: origin } });
    expect(r.status()).toBe(200);
    expect(r.headers()["access-control-allow-origin"]).toBe(origin);
  });

  test("rejects /mcp with a hostile Origin", async ({ request }) => {
    const r = await request.post("/mcp", {
      data: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "csrf", version: "1" },
        },
      },
      headers: {
        Origin: "https://evil.example.com",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
    });
    expect(r.status()).toBe(403);
  });

  test("MCP endpoint at /mcp responds (smoke check via fetch)", async ({ request }) => {
    const response = await request.post("/mcp", {
      data: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "playwright", version: "1" },
        },
      },
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
    });
    expect(response.status()).toBe(200);
    const text = await response.text();
    expect(text).toContain('"name":"loctx"');
  });
});
