/**
 * Proactive install of optional analyzer tools into loctx-managed
 * locations, so users don't hand-install system packages.
 *
 *   - lizard, semgrep  → a venv loctx owns (`<dataDir>/tools/venv`), via
 *     `python3 -m venv` + pip. A venv isn't an "externally-managed
 *     environment", so PEP 668 doesn't apply — no `--break-system-packages`,
 *     no sudo, no touching the user's Python.
 *   - ast-grep  → a prebuilt binary fetched from GitHub Releases into
 *     `<dataDir>/tools/bin` (it's a Rust binary, not a Python package).
 *
 * The caller points `analyzers.<tool>.command` at the result (config write →
 * hot-reload → backfill), so enabling a tool becomes one action. Async
 * (execFile / fetch, never spawnSync) so the daemon's HTTP handler doesn't
 * block. Shared by the CLI (`loctx install-tools`) and `/api/tools/install`.
 *
 * Note: semgrep and ast-grep only *run* once `analyzers.<tool>.rule_dirs`
 * point at rules (configured on the admin Config page); installing them just
 * provisions the binary. lizard runs with no extra config.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.js";
import { execFileAsync as exec } from "./proc.js";
import { AST_GREP_ASSETS, AST_GREP_VERSION } from "./tool-artifacts.js";

const isWin = process.platform === "win32";

export type ToolName = "lizard" | "semgrep" | "ast-grep";
export const TOOL_NAMES: ReadonlyArray<ToolName> = ["lizard", "semgrep", "ast-grep"];

export interface ToolInstallResult {
  readonly ok: boolean;
  /** Absolute path to the installed binary, when ok. */
  readonly command?: string;
  /** Failure detail, when not ok. */
  readonly error?: string;
  /** Combined stdout+stderr of the install steps, for display in logs/UI. */
  readonly log?: string;
}

const combine = (...parts: Array<string | undefined>): string =>
  parts
    .map((p) => (p ?? "").trim())
    .filter(Boolean)
    .join("\n")
    .trim();

const errLog = (err: unknown): string => {
  const e = err as { stdout?: string; stderr?: string };
  return combine(e.stdout, e.stderr) || (err as Error).message;
};

function venvPaths(config: Config): { readonly venv: string; readonly bin: string } {
  const venv = resolve(config.paths.dataDir, "tools", "venv");
  return { venv, bin: resolve(venv, isWin ? "Scripts" : "bin") };
}

function venvBin(config: Config, name: string): string {
  return resolve(venvPaths(config).bin, isWin ? `${name}.exe` : name);
}

function astGrepPath(config: Config): string {
  return resolve(config.paths.dataDir, "tools", "bin", isWin ? "ast-grep.exe" : "ast-grep");
}

/** Where a tool would live once installed by loctx, whether or not present. */
export function managedToolCommand(config: Config, name: ToolName): string {
  return name === "ast-grep" ? astGrepPath(config) : venvBin(config, name);
}

async function findPython(): Promise<string | null> {
  for (const candidate of ["python3", "python"]) {
    try {
      await exec(candidate, ["--version"]);
      return candidate;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

const tail = (err: unknown): string => {
  const stderr = (err as { stderr?: string }).stderr ?? "";
  const msg = stderr.trim() || (err as Error).message;
  return msg.split("\n").slice(-3).join(" ").trim();
};

function proxyEnv(config: Config): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (config.network.proxy !== null) {
    env["HTTPS_PROXY"] = config.network.proxy;
    env["HTTP_PROXY"] = config.network.proxy;
  }
  if (config.network.caCert !== null) env["PIP_CERT"] = config.network.caCert;
  return env;
}

const PIP_VERIFY_FLAGS = ["--require-hashes", "--only-binary=:all:"];

/** Download and verify the entire Python wheel set before changing installed packages. */
async function installPipTool(
  config: Config,
  name: Exclude<ToolName, "ast-grep">,
): Promise<ToolInstallResult> {
  const python = await findPython();
  if (python === null) {
    return {
      ok: false,
      error: `python3 not found on PATH — ${name} is a Python tool; install Python 3`,
    };
  }
  const lockPath = fileURLToPath(new URL(`./tool-locks/${name}.txt`, import.meta.url));
  const lock = await readFile(lockPath, "utf8").catch(() => "");
  if (!lock.split("\n").some((line) => line.startsWith(`${name}==`))) {
    return { ok: false, error: `${name}: missing pinned wheel verification metadata` };
  }
  const { venv, bin } = venvPaths(config);
  const steps: string[] = [];
  if (!existsSync(bin)) {
    try {
      steps.push(`$ ${python} -m venv ${venv}`);
      const r = await exec(python, ["-m", "venv", venv]);
      steps.push(combine(r.stdout, r.stderr));
    } catch (err) {
      return {
        ok: false,
        error: `could not create venv at ${venv}: ${tail(err)}`,
        log: combine(...steps, errLog(err)),
      };
    }
  }
  const pip = resolve(bin, isWin ? "pip.exe" : "pip");
  const options = { env: proxyEnv(config), maxBuffer: 64 * 1024 * 1024 };
  let staging: string | undefined;
  try {
    staging = await mkdtemp(resolve(tmpdir(), "loctx-wheels-"));
    const requirements = ["-r", lockPath];
    steps.push(`$ pip download --require-hashes (${name})`);
    const download = await exec(
      pip,
      ["download", ...PIP_VERIFY_FLAGS, "--dest", staging, ...requirements],
      options,
    );
    steps.push(combine(download.stdout, download.stderr));
    steps.push(`$ pip install --no-index --require-hashes (${name})`);
    const install = await exec(
      pip,
      [
        "install",
        ...PIP_VERIFY_FLAGS,
        "--no-index",
        "--find-links",
        staging,
        "--force-reinstall",
        ...requirements,
      ],
      options,
    );
    steps.push(combine(install.stdout, install.stderr));
  } catch (err) {
    return {
      ok: false,
      error: `could not verify or install ${name} wheels: ${tail(err)}`,
      log: combine(...steps, errLog(err)),
    };
  } finally {
    if (staging !== undefined) await rm(staging, { recursive: true, force: true });
  }
  return { ok: true, command: venvBin(config, name), log: combine(...steps) };
}

/** Fetch the prebuilt ast-grep binary into the managed tools/bin directory. */
async function installAstGrep(config: Config): Promise<ToolInstallResult> {
  const asset = AST_GREP_ASSETS[`${process.platform}-${process.arch}`];
  if (asset === undefined || !/^[a-f0-9]{64}$/.test(asset.sha256)) {
    return {
      ok: false,
      error: `no pinned ast-grep verification metadata for ${process.platform}-${process.arch}`,
    };
  }
  const binDir = resolve(config.paths.dataDir, "tools", "bin");
  const dest = astGrepPath(config);
  const url = `https://github.com/ast-grep/ast-grep/releases/download/${AST_GREP_VERSION}/${asset.filename}`;
  const steps = [`fetching ${url}`];
  let staging: string | undefined;
  try {
    const dl = await fetch(url, { headers: { "user-agent": "loctx" } });
    if (!dl.ok)
      return {
        ok: false,
        error: `ast-grep download: GitHub returned ${dl.status}`,
        log: combine(...steps),
      };
    const bytes = Buffer.from(await dl.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== asset.sha256) {
      return {
        ok: false,
        error: `SHA-256 checksum mismatch for ast-grep ${AST_GREP_VERSION} ${asset.filename}`,
        log: combine(...steps),
      };
    }

    await mkdir(binDir, { recursive: true });
    staging = await mkdtemp(resolve(binDir, ".ast-grep-"));
    const zip = resolve(staging, asset.filename);
    await writeFile(zip, bytes);
    steps.push(`verified ${bytes.length} bytes (SHA-256)`);
    const r = await exec("unzip", ["-o", zip, "-d", staging]);
    steps.push(combine(r.stdout, r.stderr));
    const binary = resolve(staging, basename(dest));
    if (!existsSync(binary)) {
      return { ok: false, error: "ast-grep binary missing after extract", log: combine(...steps) };
    }
    await chmod(binary, 0o755);
    await rename(binary, dest);
    steps.push(`installed ast-grep → ${dest}`);
    return { ok: true, command: dest, log: combine(...steps) };
  } catch (err) {
    return {
      ok: false,
      error: `ast-grep download/extract failed: ${tail(err)}`,
      log: combine(...steps, errLog(err)),
    };
  } finally {
    if (staging !== undefined) await rm(staging, { recursive: true, force: true });
  }
}

/** Provision one optional analyzer tool; returns its installed binary path. */
export async function installTool(config: Config, name: ToolName): Promise<ToolInstallResult> {
  switch (name) {
    case "lizard":
    case "semgrep":
      return installPipTool(config, name);
    case "ast-grep":
      return installAstGrep(config);
  }
}

// Back-compat shims (the CLI's no-daemon fallback imports these by name).
export const installLizard = (config: Config): Promise<ToolInstallResult> =>
  installTool(config, "lizard");
export const managedLizardCommand = (config: Config): string =>
  managedToolCommand(config, "lizard");
