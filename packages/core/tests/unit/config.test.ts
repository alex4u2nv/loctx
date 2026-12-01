import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, loadConfig, summarizeLegacyProjectConfig } from "../../src/config.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

let tmp: string;
let configPath: string;

beforeEach(() => {
  tmp = mkTmpDir();
  configPath = join(tmp, "global.yaml");
});

afterEach(() => {
  rmTmpDir(tmp);
});

describe("loadConfig precedence chain", () => {
  it("returns built-in defaults when no global file is present", () => {
    const config = loadConfig({ configPath });
    expect(config.embedding.model).toBe("Xenova/all-MiniLM-L6-v2");
    expect(config.daemon.port).toBe(3022);
    expect(config.daemon.hostname).toBe("127.0.0.1");
    expect(config.watcher.debounceMs).toBe(500);
    expect(config.source).toBeNull();
    expect(config.sources["embedding.model"]).toBe("default");
    expect(config.sources["daemon.port"]).toBe("default");
  });

  it("ships every analyzer enabled by default so the tool is useful out of the box", () => {
    const config = loadConfig({ configPath });
    expect(config.analyzers.backgroundEnabled).toBe(true);
    expect(config.analyzers.duplicates.enabled).toBe(true);
    expect(config.analyzers.lizard.enabled).toBe(true);
    expect(config.analyzers.semgrep.enabled).toBe(true);
    expect(config.analyzers.astGrep.enabled).toBe(true);
  });

  it("network defaults to direct + strict TLS (no proxy, no CA)", () => {
    const config = loadConfig({ configPath });
    expect(config.network.caCert).toBeNull();
    expect(config.network.proxy).toBeNull();
    expect(config.network.strictSsl).toBe(true);
  });

  it("network section parses ca_cert / proxy / strict_ssl from the global file", () => {
    writeFileSync(
      configPath,
      "network:\n  ca_cert: /etc/loctx/ca.pem\n  proxy: http://proxy.corp:8080\n  strict_ssl: false\n",
      "utf-8",
    );
    const config = loadConfig({ configPath });
    expect(config.network.caCert).toBe("/etc/loctx/ca.pem");
    expect(config.network.proxy).toBe("http://proxy.corp:8080");
    expect(config.network.strictSsl).toBe(false);
    expect(config.sources["network.caCert"]).toBe("global");
  });

  it("global file overrides defaults", () => {
    writeFileSync(configPath, "daemon:\n  port: 4000\nembedding:\n  model: my-model\n", "utf-8");
    const config = loadConfig({ configPath });
    expect(config.daemon.port).toBe(4000);
    expect(config.embedding.model).toBe("my-model");
    expect(config.source).toBe(configPath);
    expect(config.sources["daemon.port"]).toBe("global");
    expect(config.sources["embedding.model"]).toBe("global");
    // Defaults still apply for unset keys.
    expect(config.daemon.hostname).toBe("127.0.0.1");
    expect(config.sources["daemon.hostname"]).toBe("default");
  });

  it("rejects legacy `filtering` section in the global file", () => {
    writeFileSync(configPath, "filtering:\n  skip: true\n", "utf-8");
    expect(() => loadConfig({ configPath })).toThrow(ConfigError);
  });

  it("rejects malformed YAML", () => {
    writeFileSync(configPath, "this: is: not: valid: yaml: [\n", "utf-8");
    expect(() => loadConfig({ configPath })).toThrow(ConfigError);
  });

  it("rejects non-mapping top-level YAML", () => {
    writeFileSync(configPath, "- 1\n- 2\n", "utf-8");
    expect(() => loadConfig({ configPath })).toThrow(ConfigError);
  });

  it("flags paths source as 'env' when LOCTX_DATA_DIR is set", () => {
    const prev = process.env["LOCTX_DATA_DIR"];
    process.env["LOCTX_DATA_DIR"] = join(tmp, "alt-data");
    try {
      const config = loadConfig({ configPath });
      expect(config.sources["paths.dataDir"]).toBe("env");
    } finally {
      // Reflect.deleteProperty: same effect as `delete process.env[k]` but
      // satisfies biome's noDelete rule (whose unsafe fix would set the var
      // to the string "undefined", which is not what we want).
      if (prev === undefined) Reflect.deleteProperty(process.env, "LOCTX_DATA_DIR");
      else process.env["LOCTX_DATA_DIR"] = prev;
    }
  });

  it("surfaces LOCTX_EMBEDDING_PROVIDER as embedding.providerOverride", () => {
    const prev = process.env["LOCTX_EMBEDDING_PROVIDER"];
    process.env["LOCTX_EMBEDDING_PROVIDER"] = "fake";
    try {
      const config = loadConfig({ configPath });
      expect(config.embedding.providerOverride).toBe("fake");
      expect(config.sources["embedding.providerOverride"]).toBe("env");
    } finally {
      if (prev === undefined) Reflect.deleteProperty(process.env, "LOCTX_EMBEDDING_PROVIDER");
      else process.env["LOCTX_EMBEDDING_PROVIDER"] = prev;
    }
  });

  it("omits providerOverride when LOCTX_EMBEDDING_PROVIDER is unset", () => {
    const prev = process.env["LOCTX_EMBEDDING_PROVIDER"];
    Reflect.deleteProperty(process.env, "LOCTX_EMBEDDING_PROVIDER");
    try {
      const config = loadConfig({ configPath });
      expect(config.embedding.providerOverride).toBeUndefined();
      expect(config.sources["embedding.providerOverride"]).toBeUndefined();
    } finally {
      if (prev !== undefined) process.env["LOCTX_EMBEDDING_PROVIDER"] = prev;
    }
  });

  it("retrieval defaults to hybrid mode with k=60", () => {
    const config = loadConfig({ configPath });
    expect(config.retrieval.mode).toBe("hybrid");
    expect(config.retrieval.rrfK).toBe(60);
    expect(config.sources["retrieval.mode"]).toBe("default");
    expect(config.sources["retrieval.rrfK"]).toBe("default");
  });

  it("global retrieval section overrides defaults", () => {
    writeFileSync(configPath, "retrieval:\n  mode: vector\n  rrf_k: 100\n", "utf-8");
    const config = loadConfig({ configPath });
    expect(config.retrieval.mode).toBe("vector");
    expect(config.retrieval.rrfK).toBe(100);
    expect(config.sources["retrieval.mode"]).toBe("global");
    expect(config.sources["retrieval.rrfK"]).toBe("global");
  });

  it("rejects an unknown retrieval.mode", () => {
    writeFileSync(configPath, "retrieval:\n  mode: bogus\n", "utf-8");
    expect(() => loadConfig({ configPath })).toThrow(ConfigError);
  });

  it("auto-compaction defaults to every 24h", () => {
    const config = loadConfig({ configPath });
    expect(config.maintenance.compactIntervalHours).toBe(24);
    expect(config.sources["maintenance.compactIntervalHours"]).toBe("default");
  });

  it("parses maintenance.compact_interval_hours from the global file (0 disables)", () => {
    writeFileSync(configPath, "maintenance:\n  compact_interval_hours: 0\n", "utf-8");
    const config = loadConfig({ configPath });
    expect(config.maintenance.compactIntervalHours).toBe(0);
    expect(config.sources["maintenance.compactIntervalHours"]).toBe("global");
  });

  it("embedding.idle_unload_minutes defaults to 10 and parses from the global file (#588)", () => {
    const defaults = loadConfig({ configPath });
    expect(defaults.embedding.idleUnloadMinutes).toBe(10);
    expect(defaults.sources["embedding.idleUnloadMinutes"]).toBe("default");
    writeFileSync(configPath, "embedding:\n  idle_unload_minutes: 0\n", "utf-8");
    const config = loadConfig({ configPath });
    expect(config.embedding.idleUnloadMinutes).toBe(0);
    expect(config.sources["embedding.idleUnloadMinutes"]).toBe("global");
  });

  it("embedding.threads defaults to 0, parses, and caps at 256 (#590)", () => {
    const defaults = loadConfig({ configPath });
    expect(defaults.embedding.threads).toBe(0);
    expect(defaults.sources["embedding.threads"]).toBe("default");
    writeFileSync(configPath, "embedding:\n  threads: 4\n", "utf-8");
    const config = loadConfig({ configPath });
    expect(config.embedding.threads).toBe(4);
    expect(config.sources["embedding.threads"]).toBe("global");
    writeFileSync(configPath, "embedding:\n  threads: 9999\n", "utf-8");
    expect(loadConfig({ configPath }).embedding.threads).toBe(256);
  });

  it("resources.on_battery defaults to defer, parses normal, and rejects other values (#590)", () => {
    const defaults = loadConfig({ configPath });
    expect(defaults.resources.onBattery).toBe("defer");
    expect(defaults.sources["resources.onBattery"]).toBe("default");
    writeFileSync(configPath, "resources:\n  on_battery: normal\n", "utf-8");
    const config = loadConfig({ configPath });
    expect(config.resources.onBattery).toBe("normal");
    expect(config.sources["resources.onBattery"]).toBe("global");
    writeFileSync(configPath, "resources:\n  on_battery: sometimes\n", "utf-8");
    expect(() => loadConfig({ configPath })).toThrow(ConfigError);
    expect(() => loadConfig({ configPath })).toThrow(
      /resources\.on_battery must be one of defer, normal/,
    );
  });

  it("lifecycle defaults to suggest / 7 / 30 / 0 when the section is missing (#595)", () => {
    const config = loadConfig({ configPath });
    expect(config.lifecycle).toEqual({
      mode: "suggest",
      sleepAfterDays: 7,
      archiveAfterDays: 30,
      diskBudgetMb: 0,
      missingFolder: "archive",
      missingGraceMinutes: 60,
      missingPurgeAfterDays: 30,
    });
    for (const key of [
      "lifecycle.mode",
      "lifecycle.sleepAfterDays",
      "lifecycle.archiveAfterDays",
      "lifecycle.diskBudgetMb",
    ]) {
      expect(config.sources[key]).toBe("default");
    }
  });

  it("lifecycle loads YAML values and stamps their source (#595)", () => {
    writeFileSync(
      configPath,
      "lifecycle:\n  mode: auto\n  sleep_after_days: 0\n  archive_after_days: 3\n  disk_budget_mb: 2048\n  missing_folder: purge\n  missing_grace_minutes: 0\n",
      "utf-8",
    );
    const config = loadConfig({ configPath });
    expect(config.lifecycle).toEqual({
      mode: "auto",
      sleepAfterDays: 0,
      archiveAfterDays: 3,
      diskBudgetMb: 2048,
      missingFolder: "purge",
      missingGraceMinutes: 0,
      missingPurgeAfterDays: 30,
    });
    expect(config.sources["lifecycle.mode"]).toBe("global");
    expect(config.sources["lifecycle.diskBudgetMb"]).toBe("global");
  });

  it("lifecycle rejects an unknown mode and negative integers (#595)", () => {
    writeFileSync(configPath, "lifecycle:\n  mode: sometimes\n", "utf-8");
    expect(() => loadConfig({ configPath })).toThrow(ConfigError);
    expect(() => loadConfig({ configPath })).toThrow(
      /lifecycle\.mode must be one of off, suggest, auto/,
    );
    writeFileSync(configPath, "lifecycle:\n  missing_folder: shred\n", "utf-8");
    expect(() => loadConfig({ configPath })).toThrow(
      /lifecycle\.missing_folder must be one of archive, purge, suggest, ignore/,
    );
    for (const key of [
      "sleep_after_days",
      "archive_after_days",
      "disk_budget_mb",
      "missing_grace_minutes",
      "missing_purge_after_days",
    ]) {
      writeFileSync(configPath, `lifecycle:\n  ${key}: -1\n`, "utf-8");
      expect(() => loadConfig({ configPath }), key).toThrow(ConfigError);
    }
  });

  it("MCP admin tool is off by default and opt-in via mcp.admin_enabled", () => {
    expect(loadConfig({ configPath }).mcp.adminEnabled).toBe(false);
    writeFileSync(configPath, "mcp:\n  admin_enabled: true\n", "utf-8");
    const config = loadConfig({ configPath });
    expect(config.mcp.adminEnabled).toBe(true);
    expect(config.sources["mcp.adminEnabled"]).toBe("global");
  });
});

describe("summarizeLegacyProjectConfig", () => {
  it("returns flat leaf=value entries for a legacy daemon config", () => {
    const legacy = join(tmp, ".loctx.yaml");
    writeFileSync(legacy, "daemon:\n  port: 3022\n  hostname: localhost\n", "utf-8");
    expect(summarizeLegacyProjectConfig(legacy).sort()).toEqual([
      'daemon.hostname="localhost"',
      "daemon.port=3022",
    ]);
  });

  it("returns empty for an empty file (safe-to-delete signal)", () => {
    const legacy = join(tmp, ".loctx.yaml");
    writeFileSync(legacy, "", "utf-8");
    expect(summarizeLegacyProjectConfig(legacy)).toEqual([]);
  });

  it("flags unparseable YAML rather than crashing", () => {
    const legacy = join(tmp, ".loctx.yaml");
    writeFileSync(legacy, ":\n:\nnot: [valid: yaml\n", "utf-8");
    const summary = summarizeLegacyProjectConfig(legacy);
    expect(summary.length).toBe(1);
    expect(summary[0]).toMatch(/unparseable/);
  });
});

describe("analyzers.duplicates.winnow (#586)", () => {
  it("defaults to 25", () => {
    const config = loadConfig({ configPath });
    expect(config.analyzers.duplicates.winnow).toBe(25);
    expect(config.sources["analyzers.duplicates.winnow"]).toBe("default");
  });

  it("reads a yaml override", () => {
    writeFileSync(configPath, "analyzers:\n  duplicates:\n    winnow: 1\n", "utf-8");
    const config = loadConfig({ configPath });
    expect(config.analyzers.duplicates.winnow).toBe(1);
    expect(config.sources["analyzers.duplicates.winnow"]).toBe("global");
  });
});

describe("analyzers.batch_size (#591)", () => {
  it("defaults to 50", () => {
    const config = loadConfig({ configPath });
    expect(config.analyzers.batchSize).toBe(50);
    expect(config.sources["analyzers.batchSize"]).toBe("default");
  });

  it("reads a yaml override; 1 disables batching", () => {
    writeFileSync(configPath, "analyzers:\n  batch_size: 1\n", "utf-8");
    const config = loadConfig({ configPath });
    expect(config.analyzers.batchSize).toBe(1);
    expect(config.sources["analyzers.batchSize"]).toBe("global");
  });

  it("clamps 0 to 1 and anything above 500 to 500", () => {
    writeFileSync(configPath, "analyzers:\n  batch_size: 0\n", "utf-8");
    expect(loadConfig({ configPath }).analyzers.batchSize).toBe(1);
    writeFileSync(configPath, "analyzers:\n  batch_size: 5000\n", "utf-8");
    expect(loadConfig({ configPath }).analyzers.batchSize).toBe(500);
  });
});
