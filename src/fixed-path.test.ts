import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FIXED_DIRS, FIXED_PATH, findTool } from "./fixed-path.ts";

const made: string[] = [];
const dir = (): string => {
  const path = mkdtempSync(join(tmpdir(), "kk-fixed-path-"));
  made.push(path);
  return path;
};
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("fixed PATH", () => {
  it("is made only of absolute system folders, never the caller's PATH", () => {
    expect(FIXED_PATH.split(":")).toEqual(FIXED_DIRS);
    for (const folder of FIXED_DIRS) expect(folder.startsWith("/")).toBe(true);
    expect(FIXED_PATH).not.toContain(".");
  });

  it("finds git in a fixed folder", () => {
    const git = findTool("git");
    expect(FIXED_DIRS.some((folder) => git === join(folder, "git"))).toBe(true);
  });

  it("takes the first folder that has an executable, and skips files that are not executable", () => {
    const [first, second] = [dir(), dir()];
    writeFileSync(join(first, "tool"), "#!/bin/sh\n");
    chmodSync(join(first, "tool"), 0o644);
    writeFileSync(join(second, "tool"), "#!/bin/sh\n");
    chmodSync(join(second, "tool"), 0o755);
    expect(findTool("tool", [first, second])).toBe(join(second, "tool"));
  });

  it("refuses names with a path in them and names it cannot find", () => {
    expect(() => findTool("../git")).toThrow(/plain program name/);
    expect(() => findTool("/usr/bin/git")).toThrow(/plain program name/);
    expect(() => findTool("no-such-tool-here", [dir()])).toThrow(/not found/);
  });
});
