import { closeSync, fsyncSync, openSync, renameSync, writeFileSync } from "node:fs";

/** Writes all of `text` and flushes it to disk before returning. `flag` is `"w"`, `"a"` or `"wx"`. */
export function writeFlushed(path: string, text: string, flag: "w" | "a" | "wx"): void {
  const fd = openSync(path, flag, 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** A kill at any point leaves either the old file or the new one, never half of one. One writer at a time. */
export function replaceFile(path: string, text: string): void {
  const temp = `${path}.tmp`;
  writeFlushed(temp, text, "w");
  renameSync(temp, path);
}
