/** Tries to take the lock, says whether it did, and then stays alive until it is killed. */
import { acquireLock, LockHeldError } from "../lock.ts";

const dir = process.argv[2];
if (dir === undefined) throw new Error("Usage: lock-child <dir>");
try {
  acquireLock(dir, "night.lock");
  process.stdout.write("won\n");
} catch (error) {
  if (!(error instanceof LockHeldError)) throw error;
  process.stdout.write("held\n");
}
setInterval(() => undefined, 1_000);
