/** Tries to take the lock, says whether it did, and then stays alive until it is killed. */
import { tmpdir } from "node:os";
import { acquireLock, LockHeldError } from "../lock.ts";
import { confinePath } from "../safe-path.ts";

const arg = process.argv[2];
if (arg === undefined) throw new Error("Usage: lock-child <dir under the temp directory>");
const dir = confinePath(tmpdir(), arg);
try {
  acquireLock(dir, "night.lock");
  process.stdout.write("won\n");
} catch (error) {
  if (!(error instanceof LockHeldError)) throw error;
  process.stdout.write("held\n");
}
setInterval(() => undefined, 1_000);
