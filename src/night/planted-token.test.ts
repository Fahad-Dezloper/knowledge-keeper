import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const NIGHT_CLI = fileURLToPath(new URL("../night-cli.ts", import.meta.url));
const GH = `ghp_${"Q7w".repeat(12)}`;
const SK = `sk-ant-${"x9Z".repeat(14)}`;
const NIGHT = "planted";

/** True if this repository's .gitignore would let git commit the path. */
const allowed = (path: string): boolean => spawnSync("git", ["check-ignore", "-q", "--no-index", path]).status === 1;

describe("a fake night with planted tokens", () => {
  it("writes neither token into any file .gitignore allows under runs/<night>/", () => {
    const dir = mkdtempSync(join(tmpdir(), "kk-plant-"));
    const runs = join(dir, "runs");
    try {
      const result = spawnSync(process.execPath, [NIGHT_CLI, "--night", NIGHT, "--hours", "0.1", "--max-items", "2"], {
        encoding: "utf8",
        timeout: 120_000,
        env: {
          ...process.env,
          NODE_NO_WARNINGS: "1",
          KEEPER_FAKES: "1",
          KEEPER_RUNS_DIR: runs,
          KEEPER_FAKE_TIRION_MS: "50",
          // In the environment, in the models' replies, and so in the pull request text the crew writes.
          GH_TOKEN: GH,
          ANTHROPIC_API_KEY: SK,
          KEEPER_FAKE_PLANT: `${GH} ${SK}`,
        },
      });
      expect(result.status, result.stderr).toBe(0);
      const nightDir = join(runs, NIGHT);
      const files = readdirSync(nightDir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name));
      const kept = files.filter((file) => allowed(`runs/${NIGHT}/${relative(nightDir, file)}`));
      expect(kept.map((file) => relative(nightDir, file)).sort()).toEqual(expect.arrayContaining(["ledger.jsonl", "letter.html", "letter.md", "night.log", "trace.jsonl"]));
      for (const file of kept) {
        const text = readFileSync(file, "utf8");
        expect(text, file).not.toContain(GH);
        expect(text, file).not.toContain(SK);
        expect(text, file).not.toContain("Q7wQ7wQ7w");
        expect(text, file).not.toContain("x9Zx9Zx9Z");
      }
      // The plant did reach the crew: the ledger shows where it was hidden.
      expect(readFileSync(join(nightDir, "ledger.jsonl"), "utf8")).toContain("[redacted]");
      expect(result.stdout).not.toContain(GH);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 150_000);
});
