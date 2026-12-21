import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { confineDossier, confinePath, confineRunsDir, confineToAny, PathRefused, plainName } from "./safe-path.ts";

let base: string;
let outside: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "kk-safe-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "kk-outside-")));
  mkdirSync(join(base, "fixtures", "verified"), { recursive: true });
  writeFileSync(join(base, "fixtures", "verified", "x.json"), "{}");
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("confinePath", () => {
  it("returns the absolute path of a file or folder inside the base, existing or not", () => {
    expect(confinePath(base, "fixtures/verified/x.json")).toBe(join(base, "fixtures", "verified", "x.json"));
    expect(confinePath(base, "new/folder")).toBe(join(base, "new", "folder"));
    expect(confinePath(base, join(base, "fixtures"))).toBe(join(base, "fixtures"));
    expect(confinePath(base, ".")).toBe(base);
  });

  it.each(["../x.json", "fixtures/../../x", "/etc/passwd", "", "a\0b"])("refuses %j", (candidate) => {
    expect(() => confinePath(base, candidate)).toThrow(PathRefused);
  });

  it("refuses a sibling folder whose name starts with the base's name", () => {
    expect(() => confinePath(join(base, "fixtures"), join(base, "fixtures-evil", "x"))).toThrow(PathRefused);
  });

  it("refuses a symlink inside the base that leads out, also for a file not made yet", () => {
    symlinkSync(outside, join(base, "link"));
    expect(() => confinePath(base, "link")).toThrow(/symlink/);
    expect(() => confinePath(base, "link/new.json")).toThrow(/symlink/);
  });
});

describe("confineToAny", () => {
  it("takes a path inside any of the bases, and names them when it refuses", () => {
    expect(confineToAny([join(base, "fixtures"), join(base, ".work")], join(base, "fixtures", "verified", "x.json"), "The dossier")).toBe(join(base, "fixtures", "verified", "x.json"));
    expect(() => confineToAny([join(base, "fixtures")], join(outside, "x.json"), "The dossier")).toThrow(/The dossier must be inside .*fixtures/);
  });
});

describe("confineDossier", () => {
  it("reads a .json dossier from fixtures/ or the work folder, relative or absolute", () => {
    const work = join(base, ".work");
    expect(confineDossier(join(base, "fixtures", "verified", "x.json"), base, work)).toBe(join(base, "fixtures", "verified", "x.json"));
    expect(confineDossier(join(work, "d.json"), base, work)).toBe(join(work, "d.json"));
  });

  it("refuses anything else", () => {
    const work = join(base, ".work");
    expect(() => confineDossier(join(base, "fixtures", "..", "package.json"), base, work)).toThrow(/--dossier must be inside/);
    expect(() => confineDossier("/etc/passwd", base, work)).toThrow(/--dossier must be inside/);
    expect(() => confineDossier(join(base, "fixtures", "notes.txt"), base, work)).toThrow(/\.json file/);
  });
});

describe("the command-line entry points refuse paths outside their folders", () => {
  const node = (args: string[], env: NodeJS.ProcessEnv = {}): { status: number | null; stderr: string } => {
    const result = spawnSync(process.execPath, args, { encoding: "utf8", env: { ...process.env, ...env }, timeout: 30_000 });
    return { status: result.status, stderr: result.stderr };
  };
  it.each([
    ["check-repeats with /etc", ["src/night/check-repeats.ts", "/etc", "night-1"], /runs folder must be inside/],
    ["check-repeats with a night that is a path", ["src/night/check-repeats.ts", join(tmpdir(), "x"), "../x"], /Usage/],
    ["kill-crew with /etc", ["src/night/kill-crew.ts", "/etc", "night-1"], /runs folder must be inside/],
    ["the lock child outside the temp directory", ["src/testing/lock-child.ts", "/etc"], /outside/],
  ])("%s", (_what, args, message) => {
    const { status, stderr } = node(args);
    expect(status).not.toBe(0);
    expect(stderr).toMatch(message);
  });

  it("npm run night refuses KEEPER_RUNS_DIR outside runs/ and the temp directory", () => {
    const { status, stderr } = node(["src/night-cli.ts", "--night", "night-1"], { KEEPER_RUNS_DIR: "/etc/keeper" });
    expect(status).toBe(1);
    expect(stderr).toMatch(/KEEPER_RUNS_DIR: The runs folder must be inside/);
  });
});

describe("plainName and runs folders", () => {
  it("accepts plain names and refuses anything with a path in it", () => {
    expect(plainName("night.lock")).toBe("night.lock");
    for (const bad of ["../night.lock", "a/b", ".hidden", "..", "a..b", ""]) expect(() => plainName(bad)).toThrow(PathRefused);
  });

  it("allows the repository's runs folder and the temp directory only", () => {
    const repo = "/no-such-repo";
    expect(confineRunsDir("/no-such-repo/runs", repo)).toBe("/no-such-repo/runs");
    expect(confineRunsDir("/no-such-repo/runs/night-1", repo)).toBe("/no-such-repo/runs/night-1");
    expect(confineRunsDir(join(tmpdir(), "kk-plug", "runs"), repo)).toBe(join(tmpdir(), "kk-plug", "runs"));
    expect(() => confineRunsDir("/no-such-repo/elsewhere", repo)).toThrow(/runs folder must be inside/);
    expect(() => confineRunsDir("/etc", repo)).toThrow(PathRefused);
  });
});
