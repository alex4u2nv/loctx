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
