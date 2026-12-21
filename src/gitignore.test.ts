import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

/** True if git would ignore the path, by this repository's .gitignore. The path need not exist. */
const ignored = (path: string): boolean => {
  const result = spawnSync("git", ["check-ignore", "-q", "--no-index", path], { cwd: process.cwd() });
  if (result.status !== 0 && result.status !== 1) throw new Error(`git check-ignore failed for ${path}`);
  return result.status === 0;
};

describe(".gitignore under runs/", () => {
  it("allows a night's log, ledger, trace and letter back, after the *.log rule", () => {
    for (const file of ["night.log", "ledger.jsonl", "trace.jsonl", "letter.md", "letter.html"]) expect(ignored(`runs/2026-12-22/${file}`), file).toBe(false);
    expect(ignored("debug.log")).toBe(true);
  });

  it("keeps checkpoints, progress, chaos scratch, the registry, the lock and other files ignored", () => {
    for (const path of [
      "runs/2026-12-22/checkpoints/core-append.json",
      "runs/2026-12-22/current.json",
      "runs/2026-12-22/current.json.tmp",
      "runs/2026-12-22/chaos.jsonl",
      "runs/2026-12-22/notes.txt",
      "runs/processes.jsonl",
      "runs/night.lock.7",
      "runs/fake-world/calls.jsonl",
    ]) {
      expect(ignored(path), path).toBe(true);
    }
  });

  it("never commits the old test-run folders or a rehearsal", () => {
    for (const path of ["runs/items/ledger.jsonl", "runs/live/night.log", "runs/gate-live-1/ledger.jsonl", "runs/rehearsal-1/night.log", "runs/rehearsal-1/letter.md", "runs/rehearsal-2/ledger.jsonl"]) {
      expect(ignored(path), path).toBe(true);
    }
  });
});
