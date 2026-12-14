/** The per-user log parent the CLI derives under a temp directory, spelled
 * out here (not imported from `src/private-dir.ts`) so a test pins the
 * documented path instead of re-running the code under test. */
import path from "node:path";

export function logParentIn(
  tmp: string,
  uid: number = process.getuid?.() ?? 0,
): string {
  return path.join(tmp, `agent-primitives-${String(uid)}`);
}
