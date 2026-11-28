/**
 * Shared promisified execFile (#543). The `const exec =
 * promisify(execFile)` pair had four byte-identical copies (rule-pack,
 * lizard, ast-grep, agent-setup/templates) — flagged by loctx's own
 * semantic duplicate detection at similarity 1.0.
 */

import { type ExecFileOptions, execFile } from "node:child_process";
import { constants, setPriority } from "node:os";
import { promisify } from "node:util";

export const execFileAsync = promisify(execFile);

/**
 * execFileAsync for background analyzer work (#590): same contract, and
 * the child drops to PRIORITY_BELOW_NORMAL (nice 10 on POSIX,
 * BELOW_NORMAL on Windows) right after spawn. Failing to lower the
 * priority never fails the call. Tool detection keeps `execFileAsync`.
 */
export function execFileBackground(
  command: string,
  args: ReadonlyArray<string>,
  options: ExecFileOptions,
): Promise<{ stdout: string; stderr: string }> {
  const p = execFileAsync(command, [...args], { ...options, encoding: "utf8" });
  // promisify(execFile) attaches the ChildProcess as `child`.
  const pid = p.child.pid;
  if (pid !== undefined) {
    try {
      setPriority(pid, constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      // best effort: the child already exited, or the OS refused
    }
  }
  return p;
}
