import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DamagedLogError } from "./jsonl-log.ts";
import { Ledger, readLedger } from "./ledger.ts";
import { createRedactor } from "./redact.ts";

const A = "a".repeat(40);
const push = { branch: "keeper/core", commit: A };
const ID = `core/push/${A}`;
const redact = createRedactor(["planted-secret"]);

describe("ledger", () => {
  let dir: string;
  let path: string;
  const open = (): Ledger => new Ledger(path, redact);
  const lines = (): string[] => readFileSync(path, "utf8").split("\n").slice(0, -1);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kk-ledger-"));
    path = join(dir, "night", "ledger.jsonl");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("remembers intents, results and verdicts across restarts, and only ever appends", () => {
    const first = open();
    first.intent("core", "push", push);
    const before = readFileSync(path, "utf8");
    expect(open().openActions()).toEqual([{ id: ID, itemId: "core", action: "push", detail: push }]);
    first.done(ID, push, "acted");
    first.verdict({ outcome: "parked", itemId: "core", reason: "gate red" });
    expect(readFileSync(path, "utf8").startsWith(before)).toBe(true);
    const again = open();
    expect(again.openActions()).toEqual([]);
    expect(again.action(ID)?.result).toEqual(push);
    expect(again.verdictFor("core")?.outcome).toBe("parked");
    expect(again.recoveredLines).toBe(0);
  });

  it("refuses records that contradict earlier ones, and writes nothing for them", () => {
    const ledger = open();
    expect(() => {
      ledger.done(ID, push, "acted");
    }).toThrow("done without intent");
    ledger.intent("core", "push", push);
    expect(() => {
      ledger.intent("core", "push", push);
    }).toThrow("second intent");
    expect(() => {
      ledger.done(ID, { number: 1 } as never, "acted");
    }).toThrow();
    ledger.done(ID, push, "acted");
    expect(() => {
      ledger.done(ID, push, "acted");
    }).toThrow("after done");
    expect(lines()).toHaveLength(2);
  });

  it("records a usage-limit pause without touching any action, and reads it back", () => {
    const ledger = open();
    ledger.intent("core", "push", push);
    ledger.pause("core", "Model usage limit reached", "2026-12-21T15:30:00.000Z");
    ledger.pause("core", "Model usage limit reached; no reset time was given");
    expect(open().openActions().map(({ id }) => id)).toEqual([ID]);
    const pauses = readLedger(path).flatMap((record) => (record.type === "pause" ? [record] : []));
    expect(pauses.map(({ itemId, resumeAt }) => [itemId, resumeAt])).toEqual([
      ["core", "2026-12-21T15:30:00.000Z"],
      ["core", undefined],
    ]);
  });

  it("writes the same parking reason once", () => {
    const ledger = open();
    ledger.intent("core", "push", push);
    ledger.parked(ID, "conflict");
    ledger.parked(ID, "conflict");
    expect(lines()).toHaveLength(2);
    expect(open().openActions()[0]?.parked).toBe("conflict");
  });

  it("survives a cut at every byte of the last record", () => {
    const ledger = open();
    ledger.intent("core", "push", push);
    const kept = readFileSync(path);
    ledger.done(ID, push, "acted");
    const whole = readFileSync(path);
    for (let cut = kept.length; cut <= whole.length; cut += 1) {
      writeFileSync(path, whole.subarray(0, cut));
      const doneSurvived = cut >= whole.length - 1; // Only the newline may be missing.
      expect(readLedger(path)).toHaveLength(doneSurvived ? 2 : 1);
      const reopened = open();
      expect(reopened.openActions()).toHaveLength(doneSurvived ? 0 : 1);
      expect(reopened.recoveredLines).toBe(cut === kept.length || doneSurvived ? 0 : 1);
      expect(readFileSync(path).subarray(0, cut).equals(whole.subarray(0, cut))).toBe(true);
      if (!doneSurvived) reopened.done(ID, push, "observed");
      expect(open().openActions()).toEqual([]);
    }
  });

  it("survives a kill at every byte of the repair itself, and again in the repair of that", () => {
    open().intent("core", "push", push);
    appendFileSync(path, '{"type":"done","at":"2026');
    const torn = readFileSync(path);
    open();
    const repaired = readFileSync(path);
    for (let cut = torn.length; cut <= repaired.length; cut += 1) {
      writeFileSync(path, repaired.subarray(0, cut));
      open();
      const second = readFileSync(path);
      for (let inner = cut; inner <= second.length; inner += 7) {
        writeFileSync(path, second.subarray(0, inner));
        open().done(ID, push, "observed");
        expect(open().openActions()).toEqual([]);
      }
    }
  });

  it.each([
    ["a broken line in the middle", (all: string[]) => [all[0], all[1]?.slice(0, 30), all[2]], 2],
    ["a broken first line", (all: string[]) => ["{", all[1], all[2]], 1],
    ["an empty line", (all: string[]) => [all[0], "", all[1]], 2],
    ["an unknown record at the end", (all: string[]) => [all[0], '{"type":"gossip"}'], 2],
    ["two broken lines at the end", (all: string[]) => [all[0], '{"type":"do', '{"type":"do'], 2],
    ["a recovery with nothing before it", (all: string[]) => [all[0], '{"type":"recovered","brokenLines":1,"at":"2026-12-21T00:00:00.000Z"}'], 2],
  ])("stops at %s and names the line", (_name, damage, line) => {
    const ledger = open();
    ledger.intent("core", "push", push);
    ledger.parked(ID, "one");
    ledger.parked(ID, "two");
    const damaged = `${damage(lines()).join("\n")}\n`;
    writeFileSync(path, damaged);
    expect(open).toThrow(DamagedLogError);
    expect(open).toThrow(`at line ${line}:`);
    expect(readFileSync(path, "utf8")).toBe(damaged);
  });

  it("stops on a done record whose intent is missing", () => {
    const ledger = open();
    ledger.intent("core", "push", push);
    ledger.done(ID, push, "acted");
    writeFileSync(path, `${lines()[1] ?? ""}\n`);
    expect(open).toThrow("done without intent");
  });

  it("writes no secrets, known or recognised by their shape", () => {
    const token = `ghp_${"a1".repeat(18)}`;
    open().intent("core", "open-pr", { branch: "keeper/core", headCommit: A, title: "planted-secret", body: `x ${token} y` });
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain("planted-secret");
    expect(text).not.toContain(token);
    expect(text).toContain("[redacted]");
  });

  it("reads a ledger that does not exist as empty, without creating it", () => {
    expect(readLedger(path)).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });
});
