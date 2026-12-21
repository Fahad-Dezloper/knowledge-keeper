import { describe, expect, it } from "vitest";
import {
  changeSetSchema,
  dossierSchema,
  itemIdSchema,
  reasonSchema,
  repoPathSchema,
  verdictSchema,
  verifiedDossierSchema,
  workItemSchema,
} from "./schemas.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const accepts = (schema: { safeParse: (value: unknown) => { success: boolean } }, value: unknown): boolean =>
  schema.safeParse(value).success;

describe("item id", () => {
  it.each(["core", "core-append-12", "a".repeat(60)])("accepts %s", (id) => {
    expect(accepts(itemIdSchema, id)).toBe(true);
  });
  it.each(["", "Core", "a_b", "a/b", "..", "-a", "a-", "a--b", "a b", "a\n", "a".repeat(61)])("refuses %j", (id) => {
    expect(accepts(itemIdSchema, id)).toBe(false);
  });
});

describe("repository path", () => {
  it.each(["lib/core.js", "test/a b.js", "docs/why/..core.md"])("accepts %s", (path) => {
    expect(accepts(repoPathSchema, path)).toBe(true);
  });
  it.each(["", "/etc/passwd", "../x", "test/../lib/core.js", "./x", "a//b", "a\\b", "C:/x"])("refuses %j", (path) => {
    expect(accepts(repoPathSchema, path)).toBe(false);
  });
});

it("accepts a work item with unmeasured signals and refuses unknown fields", () => {
  const item = { id: "core", file: "lib/core.js", functionName: "append", baseCommit: A, score: 1.5, signals: {} };
  expect(accepts(workItemSchema, item)).toBe(true);
  expect(accepts(workItemSchema, { ...item, guess: 1 })).toBe(false);
  expect(accepts(workItemSchema, { ...item, signals: { lineCoverage: 1.2 } })).toBe(false);
});

describe("reason", () => {
  it("accepts a quote with its source", () => {
    expect(accepts(reasonSchema, { kind: "commit", id: A, quote: "because zip" })).toBe(true);
    expect(accepts(reasonSchema, { kind: "pr", id: "12", quote: "because zip" })).toBe(true);
  });
  it.each([
    { kind: "commit", id: A, quote: " \n" },
    { kind: "commit", id: "abc", quote: "x" },
    { kind: "pr", id: "0", quote: "x" },
    { kind: "blog", id: "1", quote: "x" },
    { kind: "issue", id: "1" },
  ])("refuses %j", (reason) => {
    expect(accepts(reasonSchema, reason)).toBe(false);
  });
});

describe("dossiers", () => {
  const reason = { kind: "issue", id: "7", quote: "it broke" };
  const behaviour = { id: "throws", statement: "Throws when closed", looksWrong: false, reasons: [reason] };
  const dossier = { itemId: "core", behaviours: [behaviour], questions: [] };

  it("refuses repeated behaviours and questions about unknown ones", () => {
    expect(accepts(dossierSchema, dossier)).toBe(true);
    expect(accepts(dossierSchema, { ...dossier, behaviours: [behaviour, behaviour] })).toBe(false);
    expect(accepts(dossierSchema, { ...dossier, questions: [{ behaviourId: "other", text: "Why?" }] })).toBe(false);
  });

  it("needs a question where no reason survived", () => {
    const bare = { ...dossier, behaviours: [{ ...behaviour, reasons: [] }], rejected: [{ behaviourId: "throws", reason, why: "off topic" }] };
    expect(accepts(verifiedDossierSchema, bare)).toBe(false);
    expect(accepts(verifiedDossierSchema, { ...bare, questions: [{ behaviourId: "throws", text: "Why?" }] })).toBe(true);
  });
});

describe("change set", () => {
  const base = { itemId: "core", sessionId: "keeper-core-1", baseCommit: A };
  const complete = { ...base, result: "complete", tirionSessionId: "sess_1a", headCommit: B, changedFiles: ["test/a.js"], model: "m" };

  it("accepts a complete result and a bare unknown one", () => {
    expect(accepts(changeSetSchema, complete)).toBe(true);
    expect(accepts(changeSetSchema, { ...base, result: "unknown", changedFiles: [] })).toBe(true);
  });
  it("does not call a run without changes or without Tirion's id complete", () => {
    expect(accepts(changeSetSchema, { ...complete, changedFiles: [] })).toBe(false);
    expect(accepts(changeSetSchema, { ...complete, tirionSessionId: undefined })).toBe(false);
  });
});

describe("verdict", () => {
  const merged = {
    outcome: "merged",
    itemId: "core",
    pullRequest: 1,
    headCommit: A,
    gate: { status: "OK", commit: A },
    checks: { allowedPaths: true, passingRuns: 3, canFail: true },
    ci: { status: "success", commit: A },
  };
  it("accepts a merge only with every check, green CI and a green gate for the same commit", () => {
    expect(accepts(verdictSchema, { ...merged, ci: { status: "success", commit: B } })).toBe(false);
    expect(accepts(verdictSchema, { ...merged, ci: { status: "failure", commit: A } })).toBe(false);
    expect(accepts(verdictSchema, { ...merged, ci: undefined })).toBe(false);
    expect(accepts(verdictSchema, merged)).toBe(true);
    expect(accepts(verdictSchema, { ...merged, gate: { status: "OK", commit: B } })).toBe(false);
    expect(accepts(verdictSchema, { ...merged, gate: { status: "ERROR", commit: A } })).toBe(false);
    expect(accepts(verdictSchema, { ...merged, gate: undefined })).toBe(false);
    expect(accepts(verdictSchema, { ...merged, checks: { ...merged.checks, passingRuns: 2 } })).toBe(false);
  });
  it("needs a reason to park or give up", () => {
    expect(accepts(verdictSchema, { outcome: "parked", itemId: "core", reason: "gate red" })).toBe(true);
    expect(accepts(verdictSchema, { outcome: "gave-up", itemId: "core", reason: " " })).toBe(false);
  });
});
