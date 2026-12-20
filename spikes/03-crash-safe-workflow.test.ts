import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { crashAndResume } from "./03-crash-safe-workflow.ts";

it("resumes after SIGKILL in step 3 without repeating steps 1 and 2", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kk-crash-test-"));
  try {
    const { killed, resumed, effects, checkpointAtKill } = await crashAndResume(dir);
    expect(killed.signal).toBe("SIGKILL");
    expect(resumed.code).toBe(0);
    expect(checkpointAtKill.next).toEqual(["step_3"]);
    expect(effects.map(({ step, event, pid }) => [step, event, pid === killed.pid ? "first" : "second"])).toEqual([
      ["step_1", "started", "first"],
      ["step_1", "finished", "first"],
      ["step_2", "started", "first"],
      ["step_2", "finished", "first"],
      ["step_3", "started", "first"],
      ["step_3", "started", "second"],
      ["step_3", "finished", "second"],
      ["step_4", "started", "second"],
      ["step_4", "finished", "second"],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
