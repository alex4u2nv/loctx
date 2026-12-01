import { afterEach, describe, expect, it, vi } from "vitest";

// node:os builtins are not spy-able as ESM namespace properties; mock the
// module and delegate to the real implementation by default.
const setPriority = vi.hoisted(() => vi.fn());
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  setPriority.mockImplementation((...args: [number, number]) => actual.setPriority(...args));
  return { ...actual, setPriority, default: { ...actual, setPriority } };
});

const { constants } = await import("node:os");
const { execFileBackground } = await import("../../src/proc.js");

afterEach(() => {
  setPriority.mockClear();
});

describe("execFileBackground (#590)", () => {
  it("resolves and lowers the child to PRIORITY_BELOW_NORMAL", async () => {
    const { stdout } = await execFileBackground(
      process.execPath,
      ["-e", "process.stdout.write('ok')"],
      {},
    );
    expect(stdout).toBe("ok");
    expect(setPriority).toHaveBeenCalledTimes(1);
    const [pid, priority] = setPriority.mock.calls[0] ?? [];
    expect(typeof pid).toBe("number");
    expect(pid).not.toBe(process.pid);
    expect(priority).toBe(constants.priority.PRIORITY_BELOW_NORMAL);
  });

  it("a throwing setPriority does not reject the call", async () => {
    setPriority.mockImplementationOnce(() => {
      throw new Error("EPERM");
    });
    await expect(execFileBackground(process.execPath, ["-e", "0"], {})).resolves.toMatchObject({
      stdout: "",
    });
  });

  it("a failing command still rejects like execFileAsync", async () => {
    await expect(
      execFileBackground(process.execPath, ["-e", "process.exit(3)"], {}),
    ).rejects.toMatchObject({ code: 3 });
  });
});
