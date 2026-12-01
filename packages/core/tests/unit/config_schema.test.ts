/**
 * config-schema.ts — effectiveSettings, the single schema-walk both the
 * web Config editor and the MCP admin_workspace get_config action read
 * their "current value" from (SRV-8).
 */

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  CONFIG_SCHEMA,
  effectiveSettings,
  getField,
  validatePatch,
} from "../../src/config-schema.js";
import { mkTmpDir, rmTmpDir } from "../helpers/tmp.js";

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

const FAKE_CONFIG = {
  workspaceRoots: ["/ws"],
  embedding: { provider: "huggingface-transformers", model: "test-model", normalize: true },
  mcp: { logMaxRows: 42, adminEnabled: true },
};

describe("effectiveSettings", () => {
  it("returns one entry per schema field, in schema order", () => {
    const settings = effectiveSettings(FAKE_CONFIG);
    const schemaKeys = CONFIG_SCHEMA.flatMap((s) => s.fields.map((f) => f.key));
    expect(settings.map((s) => s.key)).toEqual(schemaKeys);
  });

  it("plucks nested dot-path values off the live config tree", () => {
    const settings = effectiveSettings(FAKE_CONFIG);
    expect(settings.find((s) => s.key === "embedding.model")?.value).toBe("test-model");
    expect(settings.find((s) => s.key === "mcp.logMaxRows")?.value).toBe(42);
    expect(settings.find((s) => s.key === "workspaceRoots")?.value).toEqual(["/ws"]);
  });

  it("carries the schema's label, type, and default alongside the value", () => {
    const admin = effectiveSettings(FAKE_CONFIG).find((s) => s.key === "mcp.adminEnabled");
    expect(admin).toMatchObject({
      label: "admin_enabled",
      type: "bool",
      value: true,
      default: false,
    });
  });

  it("reports undefined for sections the config tree doesn't carry", () => {
    const settings = effectiveSettings({});
    expect(settings.find((s) => s.key === "daemon.port")?.value).toBeUndefined();
  });
});

describe("analyzers.duplicates.winnow (#586)", () => {
  const key = "analyzers.duplicates.winnow";

  it("is in the schema with default 25 and bounds 1..200", () => {
    expect(getField(key)).toMatchObject({
      yamlPath: ["analyzers", "duplicates", "winnow"],
      type: "int",
      default: 25,
      min: 1,
      max: 200,
    });
  });

  it("accepts the bounds and rejects 0 and 201", () => {
    expect(validatePatch({ [key]: 1 })).toEqual([]);
    expect(validatePatch({ [key]: 200 })).toEqual([]);
    expect(validatePatch({ [key]: 0 })).toHaveLength(1);
    expect(validatePatch({ [key]: 201 })).toHaveLength(1);
  });
});

describe("analyzers.batchSize (#591)", () => {
  const key = "analyzers.batchSize";

  it("is in the schema with default 50 and bounds 1..500", () => {
    expect(getField(key)).toMatchObject({
      yamlPath: ["analyzers", "batch_size"],
      type: "int",
      default: 50,
      min: 1,
      max: 500,
    });
  });

  it("accepts the bounds and rejects 0 and 501", () => {
    expect(validatePatch({ [key]: 1 })).toEqual([]);
    expect(validatePatch({ [key]: 500 })).toEqual([]);
    expect(validatePatch({ [key]: 0 })).toHaveLength(1);
    expect(validatePatch({ [key]: 501 })).toHaveLength(1);
  });
});

describe("embedding.idleUnloadMinutes (#588)", () => {
  const key = "embedding.idleUnloadMinutes";

  it("is in the schema with bounds 0..1440 and the same default as loadConfig", () => {
    expect(getField(key)).toMatchObject({
      yamlPath: ["embedding", "idle_unload_minutes"],
      type: "int",
      default: 10,
      min: 0,
      max: 1440,
    });
    // Point the data/config dirs at a temp dir: loadConfig creates them.
    const tmp = mkTmpDir("loctx-schema-");
    const saved = { data: process.env["LOCTX_DATA_DIR"], cfg: process.env["LOCTX_CONFIG_DIR"] };
    process.env["LOCTX_DATA_DIR"] = join(tmp, "data");
    process.env["LOCTX_CONFIG_DIR"] = join(tmp, "cfg");
    try {
      const config = loadConfig({ configPath: join(tmp, "missing.yaml") });
      expect(getField(key)?.default).toBe(config.embedding.idleUnloadMinutes);
    } finally {
      restoreEnv("LOCTX_DATA_DIR", saved.data);
      restoreEnv("LOCTX_CONFIG_DIR", saved.cfg);
      rmTmpDir(tmp);
    }
  });

  it("accepts the bounds and rejects -1 and 1441", () => {
    expect(validatePatch({ [key]: 0 })).toEqual([]);
    expect(validatePatch({ [key]: 1440 })).toEqual([]);
    expect(validatePatch({ [key]: -1 })).toHaveLength(1);
    expect(validatePatch({ [key]: 1441 })).toHaveLength(1);
  });
});

describe("embedding.threads and resources.onBattery (#590)", () => {
  it("are in the schema with the same defaults as loadConfig", () => {
    expect(getField("embedding.threads")).toMatchObject({
      yamlPath: ["embedding", "threads"],
      type: "int",
      default: 0,
      min: 0,
      max: 256,
    });
    expect(getField("resources.onBattery")).toMatchObject({
      yamlPath: ["resources", "on_battery"],
      type: "enum",
      default: "defer",
      enumValues: ["defer", "normal"],
    });
    const tmp = mkTmpDir("loctx-schema-");
    const saved = { data: process.env["LOCTX_DATA_DIR"], cfg: process.env["LOCTX_CONFIG_DIR"] };
    process.env["LOCTX_DATA_DIR"] = join(tmp, "data");
    process.env["LOCTX_CONFIG_DIR"] = join(tmp, "cfg");
    try {
      const config = loadConfig({ configPath: join(tmp, "missing.yaml") });
      expect(getField("embedding.threads")?.default).toBe(config.embedding.threads);
      expect(getField("resources.onBattery")?.default).toBe(config.resources.onBattery);
    } finally {
      restoreEnv("LOCTX_DATA_DIR", saved.data);
      restoreEnv("LOCTX_CONFIG_DIR", saved.cfg);
      rmTmpDir(tmp);
    }
  });

  it("validatePatch rejects an out-of-range thread count and an unknown on_battery mode", () => {
    expect(validatePatch({ "embedding.threads": 8 })).toHaveLength(0);
    expect(validatePatch({ "embedding.threads": 257 })).toHaveLength(1);
    expect(validatePatch({ "resources.onBattery": "normal" })).toHaveLength(0);
    expect(validatePatch({ "resources.onBattery": "sometimes" })).toHaveLength(1);
  });
});

describe("lifecycle section (#595)", () => {
  it("is in the schema after maintenance with the same defaults as loadConfig", () => {
    const ids = CONFIG_SCHEMA.map((s) => s.id);
    expect(ids.indexOf("lifecycle")).toBe(ids.indexOf("maintenance") + 1);
    expect(getField("lifecycle.mode")).toMatchObject({
      yamlPath: ["lifecycle", "mode"],
      type: "enum",
      default: "suggest",
      enumValues: ["off", "suggest", "auto"],
    });
    expect(getField("lifecycle.sleepAfterDays")).toMatchObject({
      yamlPath: ["lifecycle", "sleep_after_days"],
      type: "int",
      default: 7,
      min: 0,
      max: 3650,
    });
    expect(getField("lifecycle.archiveAfterDays")).toMatchObject({
      yamlPath: ["lifecycle", "archive_after_days"],
      default: 30,
      min: 0,
      max: 3650,
    });
    expect(getField("lifecycle.diskBudgetMb")).toMatchObject({
      yamlPath: ["lifecycle", "disk_budget_mb"],
      default: 0,
      min: 0,
      max: 1_048_576,
    });
    const tmp = mkTmpDir("loctx-schema-");
    const saved = { data: process.env["LOCTX_DATA_DIR"], cfg: process.env["LOCTX_CONFIG_DIR"] };
    process.env["LOCTX_DATA_DIR"] = join(tmp, "data");
    process.env["LOCTX_CONFIG_DIR"] = join(tmp, "cfg");
    try {
      const config = loadConfig({ configPath: join(tmp, "missing.yaml") });
      const values = Object.fromEntries(effectiveSettings(config).map((s) => [s.key, s.value]));
      for (const key of [
        "lifecycle.mode",
        "lifecycle.sleepAfterDays",
        "lifecycle.archiveAfterDays",
        "lifecycle.diskBudgetMb",
      ]) {
        expect(values[key], key).toEqual(getField(key)?.default);
      }
    } finally {
      restoreEnv("LOCTX_DATA_DIR", saved.data);
      restoreEnv("LOCTX_CONFIG_DIR", saved.cfg);
      rmTmpDir(tmp);
    }
  });

  it("validatePatch accepts the three modes and rejects others and out-of-range days", () => {
    for (const mode of ["off", "suggest", "auto"]) {
      expect(validatePatch({ "lifecycle.mode": mode })).toHaveLength(0);
    }
    expect(validatePatch({ "lifecycle.mode": "sometimes" })).toHaveLength(1);
    expect(validatePatch({ "lifecycle.sleepAfterDays": 0 })).toHaveLength(0);
    expect(validatePatch({ "lifecycle.sleepAfterDays": -1 })).toHaveLength(1);
    expect(validatePatch({ "lifecycle.archiveAfterDays": 3651 })).toHaveLength(1);
    expect(validatePatch({ "lifecycle.diskBudgetMb": 1_048_577 })).toHaveLength(1);
  });
});
