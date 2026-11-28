import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BackgroundGate,
  type OnBatteryMode,
  POWER_CACHE_TTL_MS,
  PowerSource,
  parsePmsetBatt,
  readLinuxPowerSupply,
} from "../../src/power.js";

// Captured from `pmset -g batt` on a MacBook on the charger.
const PMSET_AC =
  "Now drawing from 'AC Power'\n -InternalBattery-0 (id=36438115)\t100%; charged; 0:00 remaining present: true\n";
const PMSET_BATTERY =
  "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=36438115)\t87%; discharging; 5:12 remaining present: true\n";
// A desktop Mac (no battery) still reports its source on the first line.
const PMSET_DESKTOP = "Now drawing from 'AC Power'\n";
const PMSET_UPS =
  "Now drawing from 'UPS Power'\n -Back-UPS ES 700 (id=1234)\t95%; discharging; (no estimate) present: true\n";

/** Drain pending microtasks (probe promise chains) without advancing time. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe("parsePmsetBatt", () => {
  it("maps the first-line source", () => {
    expect(parsePmsetBatt(PMSET_AC)).toBe("mains");
    expect(parsePmsetBatt(PMSET_BATTERY)).toBe("battery");
    expect(parsePmsetBatt(PMSET_DESKTOP)).toBe("mains");
    expect(parsePmsetBatt(PMSET_UPS)).toBe("mains");
  });

  it("empty or garbage output is unknown", () => {
    expect(parsePmsetBatt("")).toBe("unknown");
    expect(parsePmsetBatt("pmset: command failed\n")).toBe("unknown");
  });
});

describe("readLinuxPowerSupply", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "loctx-power-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function supply(name: string, attrs: Record<string, string>): void {
    const dir = join(root, name);
    mkdirSync(dir);
    for (const [k, v] of Object.entries(attrs)) writeFileSync(join(dir, k), `${v}\n`);
  }

  it("an online Mains supply is mains", () => {
    supply("AC", { type: "Mains", online: "1" });
    supply("BAT0", { type: "Battery", status: "Charging" });
    expect(readLinuxPowerSupply(root)).toBe("mains");
  });

  it("an online USB supply is mains", () => {
    supply("ucsi-source-psy-USBC000:001", { type: "USB", online: "1" });
    supply("BAT0", { type: "Battery", status: "Discharging" });
    expect(readLinuxPowerSupply(root)).toBe("mains");
  });

  it("a discharging battery with an offline Mains supply is battery", () => {
    supply("AC", { type: "Mains", online: "0" });
    supply("BAT0", { type: "Battery", status: "Discharging" });
    expect(readLinuxPowerSupply(root)).toBe("battery");
  });

  it("a charging battery with no mains entry is unknown", () => {
    supply("BAT0", { type: "Battery", status: "Charging" });
    expect(readLinuxPowerSupply(root)).toBe("unknown");
  });

  it("an empty or missing root is unknown", () => {
    expect(readLinuxPowerSupply(root)).toBe("unknown");
    expect(readLinuxPowerSupply(join(root, "missing"))).toBe("unknown");
  });
});

describe("PowerSource", () => {
  it("probes once within the TTL and again after it", async () => {
    let t = 1_000;
    const runPmset = vi.fn(async () => PMSET_BATTERY);
    const power = new PowerSource({ platform: "darwin", env: {}, now: () => t, runPmset });
    expect(power.peek()).toBe("unknown");
    expect(await power.current()).toBe("battery");
    t += POWER_CACHE_TTL_MS - 1;
    expect(await power.current()).toBe("battery");
    expect(runPmset).toHaveBeenCalledTimes(1);
    t += 1;
    runPmset.mockResolvedValueOnce(PMSET_AC);
    expect(await power.current()).toBe("mains");
    expect(runPmset).toHaveBeenCalledTimes(2);
    expect(power.peek()).toBe("mains");
  });

  it("concurrent callers share one in-flight probe", async () => {
    let release: (s: string) => void = () => undefined;
    const runPmset = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const power = new PowerSource({ platform: "darwin", env: {}, runPmset });
    const a = power.current();
    const b = power.current();
    release(PMSET_BATTERY);
    expect(await Promise.all([a, b])).toEqual(["battery", "battery"]);
    expect(runPmset).toHaveBeenCalledTimes(1);
  });

  it("a rejecting probe yields unknown", async () => {
    const power = new PowerSource({
      platform: "darwin",
      env: {},
      runPmset: async () => {
        throw new Error("ENOENT pmset");
      },
    });
    expect(await power.current()).toBe("unknown");
  });

  it("a probe that hangs past its timeout yields unknown", async () => {
    vi.useFakeTimers();
    try {
      const power = new PowerSource({
        platform: "darwin",
        env: {},
        timeoutMs: 2_000,
        runPmset: () => new Promise<string>(() => undefined),
      });
      const p = power.current();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await p).toBe("unknown");
    } finally {
      vi.useRealTimers();
    }
  });

  it("LOCTX_POWER_SOURCE wins without probing", async () => {
    const runPmset = vi.fn(async () => PMSET_AC);
    const power = new PowerSource({
      platform: "darwin",
      env: { LOCTX_POWER_SOURCE: "battery" },
      runPmset,
    });
    expect(await power.current()).toBe("battery");
    expect(runPmset).not.toHaveBeenCalled();
  });

  it("win32 yields unknown without probing", async () => {
    const runPmset = vi.fn(async () => PMSET_BATTERY);
    const power = new PowerSource({
      platform: "win32",
      env: {},
      runPmset,
      sysfsRoot: "/nonexistent",
    });
    expect(await power.current()).toBe("unknown");
    expect(runPmset).not.toHaveBeenCalled();
  });

  it("linux reads the sysfs root", async () => {
    const root = mkdtempSync(join(tmpdir(), "loctx-power-"));
    try {
      mkdirSync(join(root, "BAT1"));
      writeFileSync(join(root, "BAT1", "type"), "Battery\n");
      writeFileSync(join(root, "BAT1", "status"), "Discharging\n");
      const power = new PowerSource({ platform: "linux", env: {}, sysfsRoot: root });
      expect(await power.current()).toBe("battery");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("BackgroundGate", () => {
  function harness(initial: string, mode: OnBatteryMode = "defer") {
    let t = 0;
    let output = initial;
    let currentMode = mode;
    const runPmset = vi.fn(async () => output);
    const power = new PowerSource({ platform: "darwin", env: {}, now: () => t, runPmset });
    const lines: string[] = [];
    const gate = new BackgroundGate(
      power,
      () => currentMode,
      (l) => lines.push(l),
      () => t,
    );
    return {
      gate,
      runPmset,
      lines,
      advance: (ms: number) => {
        t += ms;
      },
      set: (out: string) => {
        output = out;
      },
      setMode: (m: OnBatteryMode) => {
        currentMode = m;
      },
    };
  }

  it("normal mode never probes", async () => {
    const h = harness(PMSET_BATTERY, "normal");
    expect(await h.gate.allow("periodic reconcile")).toBe(true);
    expect(h.gate.deferringNow("startup analyzer backfill")).toBe(false);
    await h.gate.refresh();
    expect(h.runPmset).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  });

  it("defer on battery denies and logs once across three calls", async () => {
    const h = harness(PMSET_BATTERY);
    for (let i = 0; i < 3; i++) {
      expect(await h.gate.allow("periodic reconcile")).toBe(false);
      h.advance(POWER_CACHE_TTL_MS);
    }
    expect(h.lines).toEqual([
      "[loctx power] on battery; deferring periodic reconcile (resources.on_battery=defer)",
    ]);
  });

  it("switching to mains allows and logs one resume line", async () => {
    const h = harness(PMSET_BATTERY);
    await h.gate.allow("auto-compaction");
    h.set(PMSET_AC);
    h.advance(4 * 60_000);
    expect(await h.gate.allow("auto-compaction")).toBe(true);
    h.advance(POWER_CACHE_TTL_MS);
    expect(await h.gate.allow("auto-compaction")).toBe(true);
    expect(h.lines).toEqual([
      "[loctx power] on battery; deferring auto-compaction (resources.on_battery=defer)",
      "[loctx power] power restored; resuming auto-compaction after 4m",
    ]);
  });

  it("logs per label independently", async () => {
    const h = harness(PMSET_BATTERY);
    await h.gate.allow("periodic reconcile");
    await h.gate.allow("health scoring");
    await h.gate.allow("health scoring");
    expect(h.lines).toHaveLength(2);
  });

  it("unknown power state is treated as mains", async () => {
    const h = harness("garbage");
    expect(await h.gate.allow("periodic reconcile")).toBe(true);
    expect(h.gate.deferringNow()).toBe(false);
    expect(h.lines).toEqual([]);
  });

  it("a hot reload to normal resumes a pending deferral without probing", async () => {
    const h = harness(PMSET_BATTERY);
    await h.gate.allow("periodic reconcile");
    h.setMode("normal");
    h.advance(POWER_CACHE_TTL_MS);
    expect(await h.gate.allow("periodic reconcile")).toBe(true);
    expect(h.runPmset).toHaveBeenCalledTimes(1);
    expect(h.lines[1]).toMatch(/resuming periodic reconcile/);
  });

  it("deferringNow reflects peek() and refreshes a stale cache", async () => {
    const h = harness(PMSET_BATTERY);
    // Nothing probed yet: unknown, so not deferring; a refresh starts.
    expect(h.gate.deferringNow()).toBe(false);
    expect(h.runPmset).toHaveBeenCalledTimes(1);
    await flush();
    expect(h.gate.deferringNow()).toBe(true);
    expect(h.runPmset).toHaveBeenCalledTimes(1); // fresh: no new probe
    h.set(PMSET_AC);
    h.advance(POWER_CACHE_TTL_MS);
    expect(h.gate.deferringNow()).toBe(true); // stale value, refresh in flight
    expect(h.runPmset).toHaveBeenCalledTimes(2);
    await flush();
    expect(h.gate.deferringNow()).toBe(false);
  });

  it("deferringNow with a label logs the transition once each way", async () => {
    const h = harness(PMSET_BATTERY);
    await h.gate.refresh();
    expect(h.gate.deferringNow("startup analyzer backfill")).toBe(true);
    expect(h.gate.deferringNow("startup analyzer backfill")).toBe(true);
    h.set(PMSET_AC);
    h.advance(POWER_CACHE_TTL_MS);
    await h.gate.refresh();
    expect(h.gate.deferringNow("startup analyzer backfill")).toBe(false);
    expect(h.gate.deferringNow("startup analyzer backfill")).toBe(false);
    expect(h.lines).toEqual([
      "[loctx power] on battery; deferring startup analyzer backfill (resources.on_battery=defer)",
      "[loctx power] power restored; resuming startup analyzer backfill after 1m",
    ]);
  });
});
