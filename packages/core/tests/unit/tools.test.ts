/**
 * Analyzer installer (tools.ts) — path/command construction and the
 * error branches, exercised with mocked subprocess + fetch so no venv
 * is created, no binary downloaded, and no network hit (#470).
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.js";
import { installTool, managedToolCommand, TOOL_NAMES } from "../../src/tools.js";

const mocks = vi.hoisted(() => {
  const assets: Record<string, { filename: string; sha256: string } | undefined> = {};
  return {
    exec: vi.fn<(command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>>(),
    assets,
  };
});
vi.mock("../../src/proc.js", () => ({ execFileAsync: mocks.exec }));
vi.mock("../../src/tool-artifacts.js", () => ({
  AST_GREP_VERSION: "1.2.3",
  AST_GREP_ASSETS: mocks.assets,
}));

const target = `${process.platform}-${process.arch}`;
const fixture = "inert analyzer fixture\n";
const fixtureAsset = {
  filename: "fixture.zip",
  sha256: "5e2f724c47c3f99ba9688586459d193345cfe8853cf974a3296fc2a2c2f15ab3",
};
const ok = { stdout: "", stderr: "" };
let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "loctx-tools-test-"));
  mocks.assets[target] = fixtureAsset;
  mocks.exec.mockReset().mockRejectedValue(new Error("mocked: command not found"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dataDir, { recursive: true, force: true });
});

function fakeConfig(dataDir: string): Config {
  return {
    paths: { dataDir },
    network: { proxy: null, caCert: null },
  } as unknown as Config;
}

const installedFixture = async (tool: "lizard" | "semgrep" | "ast-grep"): Promise<string> => {
  const path = managedToolCommand(fakeConfig(dataDir), tool);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "previous install");
  return path;
};

describe("managedToolCommand path construction", () => {
  const cfg = fakeConfig("/data");

  it("puts pip tools under the managed venv bin", () => {
    const bin = process.platform === "win32" ? "Scripts" : "bin";
    const suffix = process.platform === "win32" ? ".exe" : "";
    expect(managedToolCommand(cfg, "lizard")).toBe(
      resolve("/data", "tools", "venv", bin, `lizard${suffix}`),
    );
    expect(managedToolCommand(cfg, "semgrep")).toBe(
      resolve("/data", "tools", "venv", bin, `semgrep${suffix}`),
    );
  });

  it("puts ast-grep under tools/bin", () => {
    const suffix = process.platform === "win32" ? ".exe" : "";
    expect(managedToolCommand(cfg, "ast-grep")).toBe(
      resolve("/data", "tools", "bin", `ast-grep${suffix}`),
    );
  });

  it("TOOL_NAMES lists the three optional analyzers", () => {
    expect([...TOOL_NAMES].sort()).toEqual(["ast-grep", "lizard", "semgrep"]);
  });
});

describe("installTool error branches", () => {
  it("reports a clear error when python is missing (pip tools)", async () => {
    const r = await installTool(fakeConfig(dataDir), "lizard");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatch(/python3 not found/i);
  });

  it("surfaces a pinned ast-grep download failure without extracting", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    const r = await installTool(fakeConfig(dataDir), "ast-grep");
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("GitHub returned 503") });
    expect(mocks.exec).not.toHaveBeenCalled();
  });
});

describe("ast-grep verification", () => {
  it("extracts verified bytes from the pinned URL and replaces the installed file", async () => {
    const existing = await installedFixture("ast-grep");
    const fetch = vi.fn(async () => new Response(fixture));
    vi.stubGlobal("fetch", fetch);
    mocks.exec.mockImplementation(async (command, [_overwrite, zip, _destination, staging]) => {
      expect(command).toBe("unzip");
      if (zip === undefined || staging === undefined) throw new Error("missing unzip paths");
      expect(await readFile(zip, "utf8")).toBe(fixture);
      expect(await readFile(existing, "utf8")).toBe("previous install");
      await writeFile(join(staging, basename(existing)), fixture);
      return ok;
    });

    expect(await installTool(fakeConfig(dataDir), "ast-grep")).toMatchObject({
      ok: true,
      command: existing,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      "https://github.com/ast-grep/ast-grep/releases/download/1.2.3/fixture.zip",
      expect.anything(),
    );
    expect(await readFile(existing, "utf8")).toBe(fixture);
    expect(await readdir(dirname(existing))).toEqual([basename(existing)]);
  });

  it("rejects a mismatched digest before extraction and leaves the installed file intact", async () => {
    const existing = await installedFixture("ast-grep");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("different inert fixture")),
    );
    expect(await installTool(fakeConfig(dataDir), "ast-grep")).toMatchObject({
      ok: false,
      error: expect.stringContaining("SHA-256 checksum mismatch"),
    });
    expect(mocks.exec).not.toHaveBeenCalled();
    expect(await readFile(existing, "utf8")).toBe("previous install");
    expect(await readdir(dirname(existing))).toEqual([basename(existing)]);
  });

  it.each([undefined, ""])(
    "fails closed before downloading for absent metadata (%s)",
    async (sha256) => {
      const existing = await installedFixture("ast-grep");
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      mocks.assets[target] = sha256 === undefined ? undefined : { ...fixtureAsset, sha256 };
      expect(await installTool(fakeConfig(dataDir), "ast-grep")).toMatchObject({
        ok: false,
        error: expect.stringContaining("no pinned ast-grep verification metadata"),
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(mocks.exec).not.toHaveBeenCalled();
      expect(await readFile(existing, "utf8")).toBe("previous install");
    },
  );
});

describe("Python tool verification", () => {
  it.each(["lizard", "semgrep"] as const)(
    "verifies %s wheels before installing offline",
    async (tool) => {
      const existing = await installedFixture(tool);
      mocks.exec.mockResolvedValue(ok);
      expect(await installTool(fakeConfig(dataDir), tool)).toMatchObject({
        ok: true,
        command: existing,
      });
      expect(mocks.exec).toHaveBeenCalledTimes(3);
      const download = mocks.exec.mock.calls[1]?.[1];
      const install = mocks.exec.mock.calls[2]?.[1];
      const wheelDir = download?.[download.indexOf("--dest") + 1];
      const lockPath = download?.at(-1);
      expect(download).toEqual([
        "download",
        "--require-hashes",
        "--only-binary=:all:",
        "--dest",
        expect.any(String),
        "-r",
        expect.any(String),
      ]);
      expect(install).toEqual([
        "install",
        "--require-hashes",
        "--only-binary=:all:",
        "--no-index",
        "--find-links",
        wheelDir,
        "--force-reinstall",
        "-r",
        lockPath,
      ]);
      if (lockPath === undefined) throw new Error("missing pip lock path");
      expect(await readFile(lockPath, "utf8")).toMatch(new RegExp(`^${tool}==`, "m"));
    },
  );

  it("keeps an existing analyzer when pip rejects the staged wheels", async () => {
    const existing = await installedFixture("lizard");
    mocks.exec.mockResolvedValueOnce(ok).mockRejectedValueOnce(new Error("pip: hash mismatch"));
    expect(await installTool(fakeConfig(dataDir), "lizard")).toMatchObject({
      ok: false,
      error: expect.stringContaining("hash mismatch"),
    });
    expect(mocks.exec).toHaveBeenCalledTimes(2);
    expect(await readFile(existing, "utf8")).toBe("previous install");
  });
});
