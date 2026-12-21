import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config.ts";
import { runItem } from "../item/workflow.ts";
import { openNight, type Night } from "../night.ts";
import { fakeSurvey } from "../testing/fake-night.ts";
import { readCalls } from "../testing/fakes.ts";
import { assembleItem, createCrew, fakeModeAllowed, type CrewOptions } from "./assemble.ts";

describe("fake mode", () => {
  it("needs KEEPER_FAKES=1 and a runs folder under the temp directory", () => {
    const inTemp = join(tmpdir(), "kk-not-created-yet", "runs");
    expect(fakeModeAllowed({}, inTemp)).toBe(false);
    expect(fakeModeAllowed({ KEEPER_FAKES: "1" }, inTemp)).toBe(true);
    // A repository's own runs folder, outside the temp directory. Not process.cwd(): a fresh clone may sit under it.
    expect(fakeModeAllowed({ KEEPER_FAKES: "1" }, join("/", "no-such-repo", "runs"))).toBe(false);
    expect(fakeModeAllowed({ KEEPER_FAKES: "1" }, tmpdir())).toBe(false);
    expect(fakeModeAllowed({ KEEPER_FAKES: "1" }, join(tmpdir(), "..", "elsewhere"))).toBe(false);
  });
});

describe("assembleItem in fake mode", () => {
  let dir: string;
  let night: Night | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kk-assemble-"));
  });
  afterEach(() => {
    night?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs one item through a real child-process fake Tirion, the fake gate and the merge, once each", async () => {
    const world = join(dir, "world");
    const options: CrewOptions = {
      mode: "fake",
      config: loadConfig({}, dir),
      publish: true,
      track: (id, work) => {
        if (night === undefined) throw new Error("not open");
        return night.context.processes.track(id, work);
      },
      fake: { world, tirionSleepMs: 10 },
    };
    const crew = createCrew(options);
    night = await openNight({ runsDir: join(dir, "runs"), night: "fake", ports: crew.ports, secrets: [] });
    const survey = fakeSurvey();
    const [item] = survey.items;
    if (item === undefined) throw new Error("empty survey");
    const location = survey.locations[item.id];
    if (location === undefined) throw new Error("no location");
    const { steps } = assembleItem(crew, options, item, location, { night, publish: true });
    await runItem({ itemId: item.id, night, steps });
    expect(night.ledger.verdictFor(item.id)?.outcome).toBe("merged");
    expect(readCalls(world).map(({ kind }) => kind)).toEqual(["push", "open-pr", "merge"]);
    expect(existsSync(join(world, "worktrees", item.id, "docs", "why", `${item.id}.md`))).toBe(true);
  }, 30_000);

  it("hands a gate retry's saved bag to the steps", async () => {
    const options: CrewOptions = { mode: "fake", config: loadConfig({}, dir), publish: true, track: (_id, work) => work({}), fake: { world: join(dir, "world") } };
    const crew = createCrew(options);
    night = await openNight({ runsDir: join(dir, "runs"), night: "fake", ports: crew.ports, secrets: [] });
    const survey = fakeSurvey();
    const [item] = survey.items;
    const location = item === undefined ? undefined : survey.locations[item.id];
    if (item === undefined || location === undefined) throw new Error("empty survey");
    // A saved run with no pull request: the retry must refuse it, which only happens if the bag arrived.
    const { steps } = assembleItem(crew, options, item, location, { night, publish: true, retryGateFrom: { item } });
    await expect(Promise.resolve().then(() => steps.select({}))).rejects.toThrow(/no pull request to retry the gate on/);
  });
});
