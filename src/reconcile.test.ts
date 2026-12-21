import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ActionDetail, ActionName } from "./actions.ts";
import { Ledger, readLedger } from "./ledger.ts";
import type { ActionContext, TirionPort } from "./ports.ts";
import { reconcile, runAction, UnknownResultError } from "./reconcile.ts";
import { createRedactor } from "./redact.ts";
import { addCall, createFakePorts, readCalls, sha, type Call } from "./testing/fakes.ts";

const HEAD = sha("head");
const OTHER = sha("other");
const branch = "keeper/core";
const push = { branch, commit: HEAD };
const openPr = { branch, headCommit: HEAD, title: "Lock in append", body: "" };
const merge = { number: 1, branch, headCommit: HEAD };
const write = { round: 1, sessionId: "keeper-core-1", baseCommit: sha("base"), prompt: "write tests" };

const opened: Call = { kind: "open-pr", branch, headCommit: HEAD };
const openedOther: Call = { kind: "open-pr", branch, headCommit: OTHER };
const merged: Call = { kind: "merge", number: 1 };
const closed: Call = { kind: "close-pr", number: 1 };
const pushed: Call = { kind: "push", branch, commit: HEAD };
const pushedOther: Call = { kind: "push", branch, commit: OTHER };

describe("actions after a restart", () => {
  let dir: string;
  let tirion: TirionPort;
  let runs: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kk-reconcile-"));
    runs = 0;
    tirion = {
      run: () => {
        runs += 1;
        return Promise.resolve();
      },
      inspect: ({ itemId, sessionId, baseCommit }) =>
        Promise.resolve({ result: "unknown", itemId, sessionId, baseCommit, changedFiles: [] }),
    };
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const ledgerPath = (): string => join(dir, "ledger.jsonl");
  const restart = (): Ledger => new Ledger(ledgerPath(), createRedactor(["planted-secret"]));
  const context = (): ActionContext => ({ ...createFakePorts(dir), tirion, processes: { track: (_itemId, work) => work({}) } });
  /** A dead crew's intent, then a world that looks like `calls`. */
  const crashed = <N extends ActionName>(action: N, detail: ActionDetail<N>, calls: readonly Call[]): Ledger => {
    restart().intent("core", action, detail);
    for (const call of calls) addCall(dir, call);
    return restart();
  };

  it("acts once, then reuses the saved result without asking the world again", async () => {
    expect(await runAction(restart(), context(), "core", "push", push)).toMatchObject({ state: "finished", how: "acted" });
    addCall(dir, pushedOther);
    expect(await runAction(restart(), context(), "core", "push", push)).toEqual({ state: "finished", how: "reused", result: push });
    expect(readCalls(dir)).toEqual([pushed, pushedOther]);
  });

  it.each<[string, ActionName, ActionDetail<ActionName>, Call[]]>([
    ["push", "push", push, [pushed]],
    ["open pull request", "open-pr", openPr, [opened]],
    ["pull request merged meanwhile", "open-pr", openPr, [opened, merged]],
    ["merge", "merge", merge, [opened, merged]],
  ])("only writes done when it already happened: %s", async (_name, action, detail, calls) => {
    const ledger = crashed(action, detail, calls);
    expect(await runAction(ledger, context(), "core", action, detail)).toMatchObject({ state: "finished", how: "observed" });
    expect(readCalls(dir)).toEqual(calls);
    expect(readLedger(ledgerPath()).map(({ type }) => type)).toEqual(["intent", "done"]);
  });

  it.each<[string, ActionName, ActionDetail<ActionName>, Call[], Call]>([
    ["push to a new branch", "push", push, [], pushed],
    ["push of a repair", "push", { ...push, previousCommit: OTHER }, [pushedOther], pushed],
    ["open pull request", "open-pr", openPr, [pushed], opened],
    ["merge", "merge", merge, [opened], merged],
  ])("acts once when it did not happen: %s", async (_name, action, detail, before, expected) => {
    const ledger = crashed(action, detail, before);
    expect(await runAction(ledger, context(), "core", action, detail)).toMatchObject({ state: "finished", how: "acted" });
    expect(readCalls(dir)).toEqual([...before, expected]);
  });

  it.each<[string, ActionName, ActionDetail<ActionName>, Call[], string]>([
    ["someone else's commit on the branch", "push", push, [pushedOther], "unexpected commit"],
    ["branch deleted before a repair", "push", { ...push, previousCommit: OTHER }, [pushedOther, { kind: "delete-branch", branch }], "gone"],
    ["two pull requests", "open-pr", openPr, [opened, opened], "2 pull requests"],
    ["pull request closed by someone", "open-pr", openPr, [opened, closed], "closed"],
    ["pull request for another commit", "open-pr", openPr, [openedOther], "unexpected commit"],
    ["merge target missing", "merge", merge, [], "not found"],
    ["merge target closed", "merge", merge, [opened, closed], "closed"],
    ["merged at another commit", "merge", merge, [openedOther, merged], "unexpected commit"],
  ])("does not act when it cannot tell: %s", async (_name, action, detail, calls, reason) => {
    const ledger = crashed(action, detail, calls);
    const outcome = await runAction(ledger, context(), "core", action, detail);
    expect(outcome).toMatchObject({ state: "parked" });
    expect(outcome.state === "parked" && outcome.reason).toContain(reason);
    expect(readCalls(dir)).toEqual(calls);
    expect(restart().openActions()[0]?.parked).toContain(reason);
  });

  it("refuses to reuse an id for a different action", async () => {
    await runAction(restart(), context(), "core", "open-pr", openPr);
    const outcome = await runAction(restart(), context(), "core", "open-pr", { ...openPr, headCommit: OTHER });
    expect(outcome).toMatchObject({ state: "parked" });
    expect(readCalls(dir)).toHaveLength(1);
  });

  it("recognises its own action when the details held a secret", async () => {
    const detail = { ...openPr, body: "see planted-secret" };
    const ledger = crashed("open-pr", detail, [opened]);
    expect(await runAction(ledger, context(), "core", "open-pr", detail)).toMatchObject({ how: "observed" });
  });

  it("keeps the intent open when an action fails, and asks the world before trying again", async () => {
    const broken = context();
    const lostReply: ActionContext = {
      ...broken,
      git: {
        ...broken.git,
        push: async (request) => {
          await broken.git.push(request);
          throw new Error("connection lost");
        },
      },
    };
    const ledger = restart();
    await expect(runAction(ledger, lostReply, "core", "push", push)).rejects.toThrow("connection lost");
    expect(await runAction(ledger, context(), "core", "push", push)).toMatchObject({ how: "observed" });
    expect(readCalls(dir)).toEqual([pushed]);
  });

  it("does not take Tirion's end for success, and continues the same session next time", async () => {
    const ledger = restart();
    await expect(runAction(ledger, context(), "core", "write", write)).rejects.toThrow(UnknownResultError);
    expect(ledger.openActions()).toHaveLength(1);
    const sessions: string[] = [];
    const incomplete = tirion;
    let finished = false;
    tirion = {
      run: ({ sessionId }) => {
        sessions.push(sessionId);
        finished = true;
        return Promise.resolve();
      },
      inspect: async (request) => {
        const changes = await incomplete.inspect(request);
        if (!finished) return changes;
        return { ...changes, result: "complete", tirionSessionId: "sess_1a", headCommit: HEAD, changedFiles: ["test/a.js"], model: "m" };
      },
    };
    expect(await runAction(ledger, context(), "core", "write", write)).toMatchObject({ how: "acted" });
    expect(sessions).toEqual([write.sessionId]);
    expect(runs).toBe(1);
  });

  it("reconciles every open intent without acting on any", async () => {
    const ledger = restart();
    ledger.intent("core", "push", push);
    ledger.intent("core", "merge", merge);
    ledger.intent("core", "write", write);
    addCall(dir, pushed);
    expect(await reconcile(ledger, context())).toEqual([
      { id: `core/push/${HEAD}`, state: "happened" },
      { id: "core/merge", state: "unclear", reason: "Pull request 1 was not found" },
      { id: "core/write/1", state: "did-not-happen" },
    ]);
    expect(readCalls(dir)).toEqual([pushed]);
    expect(runs).toBe(0);
    expect(restart().openActions().map(({ id }) => id)).toEqual(["core/merge", "core/write/1"]);
  });
});
