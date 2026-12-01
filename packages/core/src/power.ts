/**
 * Power-source probe and the gate background work checks before it
 * starts (#590). On battery with `resources.on_battery: defer`, periodic
 * reconcile, auto-compaction, debounced health scoring and the startup
 * analyzer backfill wait for mains; everything user-facing still runs.
 *
 * "unknown" (desktop, VM, unsupported platform, probe failure) is
 * treated as mains everywhere: a probe that cannot tell must never stop
 * background upkeep.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileAsync } from "./proc.js";

export type PowerState = "mains" | "battery" | "unknown";
export type OnBatteryMode = "defer" | "normal";

/** How long a probed power state is reused. */
export const POWER_CACHE_TTL_MS = 60_000;
/** How often deferred background work re-checks the power source. */
export const POWER_RECHECK_MS = 120_000;
/** Upper bound on one probe; a slower probe reports "unknown". */
const PROBE_TIMEOUT_MS = 2_000;

export interface PowerSourceOptions {
  /** Default `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Default `Date.now`. */
  readonly now?: () => number;
  /** Default: `pmset -g batt` with a 2 s timeout. */
  readonly runPmset?: () => Promise<string>;
  /** Default `/sys/class/power_supply`. */
  readonly sysfsRoot?: string;
  /** Probe timeout in ms. Default 2000. */
  readonly timeoutMs?: number;
}

/**
 * Map `pmset -g batt` output to a state. Its first line reads
 * `Now drawing from 'AC Power'` or `Now drawing from 'Battery Power'`;
 * any source other than the battery (AC, UPS) counts as mains.
 */
export function parsePmsetBatt(stdout: string): PowerState {
  const match = /Now drawing from '([^']+)'/.exec(stdout);
  if (match === null) return "unknown";
  return match[1] === "Battery Power" ? "battery" : "mains";
}

function readAttr(dir: string, name: string): string | null {
  try {
    return readFileSync(join(dir, name), "utf-8").trim();
  } catch {
    return null;
  }
}

/**
 * Read the Linux sysfs power-supply class. An online Mains or USB supply
 * wins; otherwise a discharging battery means battery; anything else
 * (no entries, a charging battery with no mains entry) is unknown.
 */
export function readLinuxPowerSupply(root: string): PowerState {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return "unknown";
  }
  const supplies = names.map((name) => {
    const dir = join(root, name);
    return {
      type: readAttr(dir, "type"),
      online: readAttr(dir, "online"),
      status: readAttr(dir, "status"),
    };
  });
  if (supplies.some((s) => (s.type === "Mains" || s.type === "USB") && s.online === "1")) {
    return "mains";
  }
  if (supplies.some((s) => s.type === "Battery" && s.status === "Discharging")) {
    return "battery";
  }
  return "unknown";
}

async function defaultRunPmset(): Promise<string> {
  const { stdout } = await execFileAsync("pmset", ["-g", "batt"], {
    timeout: PROBE_TIMEOUT_MS,
    encoding: "utf8",
  });
  return stdout;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`power probe timed out after ${ms}ms`)), ms);
    timer.unref?.();
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Cached, de-duplicated power-source probe. Never rejects. */
export class PowerSource {
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly runPmset: () => Promise<string>;
  private readonly sysfsRoot: string;
  private readonly timeoutMs: number;
  private last: { readonly state: PowerState; readonly at: number } | null = null;
  private inFlight: Promise<PowerState> | null = null;

  constructor(options: PowerSourceOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.runPmset = options.runPmset ?? defaultRunPmset;
    this.sysfsRoot = options.sysfsRoot ?? "/sys/class/power_supply";
    this.timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  }

  /** Cached for POWER_CACHE_TTL_MS; concurrent callers share one probe. Never rejects. */
  current(): Promise<PowerState> {
    if (!this.isStale()) return Promise.resolve(this.peek());
    if (this.inFlight !== null) return this.inFlight;
    const p = this.probe().then((state) => {
      this.last = { state, at: this.now() };
      this.inFlight = null;
      return state;
    });
    this.inFlight = p;
    return p;
  }

  /** Last settled value without probing; "unknown" before the first probe. */
  peek(): PowerState {
    return this.last?.state ?? "unknown";
  }

  /** True when no value is cached or the cached one is older than the TTL. */
  isStale(): boolean {
    return this.last === null || this.now() - this.last.at >= POWER_CACHE_TTL_MS;
  }

  private async probe(): Promise<PowerState> {
    const override = this.env["LOCTX_POWER_SOURCE"];
    if (override === "battery" || override === "mains") return override;
    try {
      if (this.platform === "darwin") {
        return parsePmsetBatt(await withTimeout(this.runPmset(), this.timeoutMs));
      }
      if (this.platform === "linux") return readLinuxPowerSupply(this.sysfsRoot);
    } catch {
      // Probe failure: unknown, which every caller treats as mains.
    }
    return "unknown";
  }
}

/**
 * Decides whether a kind of background work may start now, and logs
 * exactly one line when a kind first defers and one when it resumes.
 */
export class BackgroundGate {
  private readonly deferredSince = new Map<string, number>();

  constructor(
    private readonly power: PowerSource,
    private readonly mode: () => OnBatteryMode,
    private readonly log: (line: string) => void = (line) => console.error(line),
    private readonly now: () => number = Date.now,
  ) {}

  /** True when `label` work may start now. Logs the first deferral and the resume per label. */
  async allow(label: string): Promise<boolean> {
    // `normal` never probes; a pending deferral from before a hot reload resumes.
    const deny = this.mode() === "defer" && (await this.power.current()) === "battery";
    this.transition(label, deny);
    return !deny;
  }

  /**
   * Synchronous view from the last probe; starts a refresh when the cache
   * is stale. With `label`, logs the deferral / resume transition the same
   * way `allow` does.
   */
  deferringNow(label?: string): boolean {
    let deny = false;
    if (this.mode() === "defer") {
      if (this.power.isStale()) void this.power.current();
      deny = this.power.peek() === "battery";
    }
    if (label !== undefined) this.transition(label, deny);
    return deny;
  }

  /**
   * Settle a fresh probe so the next `deferringNow()` sees real state
   * rather than the pre-probe "unknown". No probe in `normal` mode.
   */
  async refresh(): Promise<void> {
    if (this.mode() === "defer") await this.power.current();
  }

  private transition(label: string, deny: boolean): void {
    const since = this.deferredSince.get(label);
    if (deny && since === undefined) {
      this.log(`[loctx power] on battery; deferring ${label} (resources.on_battery=defer)`);
      this.deferredSince.set(label, this.now());
    } else if (!deny && since !== undefined) {
      const minutes = Math.round((this.now() - since) / 60_000);
      this.log(`[loctx power] power restored; resuming ${label} after ${minutes}m`);
      this.deferredSince.delete(label);
    }
  }
}
