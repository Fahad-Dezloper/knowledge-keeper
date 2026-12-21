/**
 * Everything the letter may say, built by code from the ledger alone. The writer gets this as data, and the
 * checker refuses any number, pull request, commit or link that is not in it.
 */
import { existsSync, readFileSync } from "node:fs";
import { ledgerRecordSchema, type LedgerRecord, type TestCounts } from "../ledger.ts";
import type { Verdict } from "../schemas.ts";

export type Label = "Safe" | "Behaviour locked, reason unknown" | "Needs you" | "Gave up";

export interface Evidence {
  readonly text: string;
  readonly link: string;
}

export interface ItemFact {
  readonly itemId: string;
  readonly outcome: Verdict["outcome"];
  readonly label: Label;
  readonly reason?: string;
  readonly pullRequest?: { readonly number: number; readonly url: string };
  readonly headCommit?: { readonly sha: string; readonly url: string };
  readonly mergeCommit?: { readonly sha: string; readonly url: string };
  readonly whyNote?: { readonly path: string; readonly url: string };
  readonly behaviours: number;
  readonly reasonsKept: number;
  readonly questions: readonly { readonly text: string; readonly looksWrong: boolean; readonly evidence: Evidence }[];
  readonly looksWrong: readonly { readonly statement: string; readonly evidence: Evidence }[];
  readonly minutes?: number;
  readonly evidence: Evidence;
}

/** An item that was started and was still running when the night last stopped: it has no verdict yet. */
export interface UnfinishedFact {
  readonly itemId: string;
  readonly key: string;
  readonly pullRequest?: { readonly number: number; readonly url: string };
  readonly evidence: Evidence;
}

export interface LetterFacts {
  readonly night: string;
  readonly fork: string;
  readonly counts: {
    readonly merged: number;
    readonly parked: number;
    readonly gaveUp: number;
    readonly unfinished: number;
    readonly crashes: number;
    readonly resumes: number;
    readonly pauses: number;
    readonly items: number;
  };
  readonly items: readonly ItemFact[];
  readonly unfinished: readonly UnfinishedFact[];
  /** Why the night last stopped: finished, deadline or max-items. */
  readonly stopReason?: string;
  readonly crashes: readonly { readonly at: string; readonly source: string; readonly step?: string; readonly itemId?: string; readonly evidence: Evidence }[];
  readonly pauses: readonly { readonly at: string; readonly itemId: string; readonly reason: string; readonly resumeAt?: string; readonly evidence: Evidence }[];
  readonly resumes: readonly { readonly at: string; readonly evidence: Evidence }[];
  readonly measures: { readonly before?: Measure; readonly after?: Measure };
  readonly cost?: { readonly usd: number; readonly provider: string; readonly evidence: Evidence };
  /**
   * How long the night actually ran: the sum of its runs, each from a start or resume to its stop, its kill,
   * or its last ledger record. Time while no copy was running is not counted.
   */
  readonly ranMinutes?: number;
  /** How many runs the night took, and so how many times it was started again (after a stop or a crash). */
  readonly runs?: number;
  readonly restarts?: number;
  readonly ledger: Evidence;
  readonly log: Evidence;
  /** Every link the letter may hold. */
  readonly links: readonly string[];
  /** Every number the letter may hold, as text. */
  readonly numbers: readonly string[];
  /** Every commit sha the letter may name. */
  readonly shas: readonly string[];
  readonly pullRequests: readonly number[];
}

export interface Measure {
  readonly commit: string;
  readonly commitUrl: string;
  readonly tests: TestCounts;
  readonly evidence: Evidence;
}

export interface NumberedRecord {
  readonly line: number;
  readonly record: LedgerRecord;
}

/** The ledger's records with their line numbers, for evidence links. Recovery lines and cut lines are skipped. */
export function readNumberedLedger(path: string): NumberedRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((text, index) => {
      try {
        const parsed = ledgerRecordSchema.safeParse(JSON.parse(text));
        return parsed.success ? [{ line: index + 1, record: parsed.data }] : [];
      } catch {
        return [];
      }
    });
}

const ledgerLink = (line: number): Evidence => ({ text: `ledger L${String(line)}`, link: `ledger.jsonl#L${String(line)}` });
const minutesOf = (ms: number): number => Math.max(1, Math.round(ms / 60_000));

export interface RunTime {
  readonly ranMs: number;
  readonly runs: number;
  readonly restarts: number;
}

/**
 * The time the night really ran, from the ledger's start, resume, crash and stop records. Each start or
 * resume opens a run. A stop ends it. A run that was killed ends at its chaos kill time if one was recorded,
 * else at its last ledger record. Gaps between runs, such as a stop followed by a later resume, are left out.
 */
export function measureRunTime(records: readonly NumberedRecord[]): RunTime | undefined {
  const spans: { start: number; end: number }[] = [];
  let open: { start: number; end: number } | undefined;
  const kills: number[] = [];
  for (const { record } of records) {
    const at = Date.parse(record.at);
    if (record.type === "night" && (record.event === "start" || record.event === "resume")) {
      if (open !== undefined) spans.push(open);
      open = { start: at, end: at };
      continue;
    }
    if (record.type === "night" && record.event === "crash" && record.killedAt !== undefined) kills.push(Date.parse(record.killedAt));
    if (open === undefined) continue;
    open.end = Math.max(open.end, at);
    if (record.type === "night" && record.event === "stop") {
      spans.push(open);
      open = undefined;
    }
  }
  if (open !== undefined) spans.push(open);
  if (spans.length === 0) return undefined;
  for (const killed of kills) {
    const index = spans.findLastIndex(({ start }) => start <= killed);
    const span = spans[index];
    const next = spans[index + 1];
    if (span !== undefined && (next === undefined || killed <= next.start)) span.end = Math.max(span.end, killed);
  }
  const ranMs = spans.reduce((sum, { start, end }) => sum + (end - start), 0);
  return { ranMs, runs: spans.length, restarts: spans.length - 1 };
}

interface Investigation {
  readonly dossier?: { readonly behaviours?: readonly { readonly id: string; readonly statement: string; readonly looksWrong: boolean; readonly reasons: readonly unknown[] }[]; readonly questions?: readonly { readonly behaviourId: string; readonly text: string }[] };
  readonly verdicts?: { readonly verdicts?: readonly { readonly behaviourId: string; readonly keep: boolean }[] };
}

export function buildFacts(records: readonly NumberedRecord[], options: { readonly night: string; readonly fork: string }): LetterFacts {
  const { fork } = options;
  const github = `https://github.com/${fork}`;
  const intents = new Map<string, { readonly itemId: string; readonly action: string; readonly line: number }>();
  const done = new Map<string, { readonly result: unknown; readonly line: number }>();
  const verdicts = new Map<string, { readonly verdict: Verdict; readonly line: number }>();
  for (const { line, record } of records) {
    if (record.type === "intent") intents.set(record.id, { itemId: record.itemId, action: record.action, line });
    if (record.type === "done") done.set(record.id, { result: record.result, line });
    if (record.type === "verdict") verdicts.set(record.verdict.itemId, { verdict: record.verdict, line });
  }
  /** The latest done result of an action of this item, its `-retry` attempt included. */
  const resultOf = (itemId: string, action: string): { readonly result: unknown; readonly line: number } | undefined => {
    let found: { readonly result: unknown; readonly line: number } | undefined;
    for (const [id, intent] of intents) {
      if (intent.action !== action || (intent.itemId !== itemId && intent.itemId !== `${itemId}-retry`)) continue;
      const result = done.get(id);
      if (result !== undefined && (found === undefined || result.line > found.line)) found = result;
    }
    return found;
  };
  const durations = new Map<string, number>();
  for (const { record } of records) {
    if (record.type === "night" && record.event === "item-end" && record.itemId !== undefined && record.durationMs !== undefined) {
      durations.set(record.itemId, (durations.get(record.itemId) ?? 0) + record.durationMs);
    }
  }

  const items: ItemFact[] = [...verdicts.values()].map(({ verdict, line }) => {
    const investigation = resultOf(verdict.itemId, "investigate");
    const found = (investigation?.result ?? {}) as Investigation;
    const behaviours = found.dossier?.behaviours ?? [];
    const kept = (found.verdicts?.verdicts ?? []).filter(({ keep }) => keep);
    const looksWrongIds = new Set(behaviours.filter(({ looksWrong }) => looksWrong).map(({ id }) => id));
    const investigationLink = investigation === undefined ? ledgerLink(line) : ledgerLink(investigation.line);
    const merge = resultOf(verdict.itemId, "merge");
    const mergeSha = (merge?.result as { mergeCommit?: string } | undefined)?.mergeCommit;
    const pull = "pullRequest" in verdict && verdict.pullRequest !== undefined ? verdict.pullRequest : undefined;
    const head = "headCommit" in verdict && verdict.headCommit !== undefined ? verdict.headCommit : undefined;
    const label: Label = verdict.outcome === "merged" ? (kept.length > 0 ? "Safe" : "Behaviour locked, reason unknown") : verdict.outcome === "parked" ? "Needs you" : "Gave up";
    const ms = durations.get(verdict.itemId);
    return {
      itemId: verdict.itemId,
      outcome: verdict.outcome,
      label,
      ...("reason" in verdict ? { reason: verdict.reason } : {}),
      ...(pull === undefined ? {} : { pullRequest: { number: pull, url: `${github}/pull/${String(pull)}` } }),
      ...(head === undefined ? {} : { headCommit: { sha: head, url: `${github}/commit/${head}` } }),
      ...(mergeSha === undefined ? {} : { mergeCommit: { sha: mergeSha, url: `${github}/commit/${mergeSha}` } }),
      ...(mergeSha === undefined || verdict.outcome !== "merged" ? {} : { whyNote: { path: `docs/why/${verdict.itemId}.md`, url: `${github}/blob/${mergeSha}/docs/why/${verdict.itemId}.md` } }),
      behaviours: behaviours.length,
      reasonsKept: kept.length,
      questions: (found.dossier?.questions ?? []).map(({ behaviourId, text }) => ({ text, looksWrong: looksWrongIds.has(behaviourId), evidence: investigationLink })),
      looksWrong: behaviours.filter(({ looksWrong }) => looksWrong).map(({ statement }) => ({ statement, evidence: investigationLink })),
      ...(ms === undefined ? {} : { minutes: minutesOf(ms) }),
      evidence: ledgerLink(line),
    };
  });

  const nightRecords = records.filter((entry): entry is { line: number; record: Extract<LedgerRecord, { type: "night" }> } => entry.record.type === "night");
  const crashes = nightRecords
    .filter(({ record }) => record.event === "crash")
    .map(({ line, record }) => ({
      at: record.killedAt ?? record.at,
      source: record.source ?? "lock",
      ...(record.step === undefined ? {} : { step: record.step }),
      ...(record.itemId === undefined ? {} : { itemId: record.itemId }),
      evidence: ledgerLink(line),
    }));
  const resumes = nightRecords.filter(({ record }) => record.event === "resume").map(({ line, record }) => ({ at: record.at, evidence: ledgerLink(line) }));
  const pauses = records.flatMap(({ line, record }) =>
    record.type === "pause" ? [{ at: record.at, itemId: record.itemId, reason: record.reason, ...(record.resumeAt === undefined ? {} : { resumeAt: record.resumeAt }), evidence: ledgerLink(line) }] : [],
  );
  const measure = (phase: "before" | "after"): Measure | undefined => {
    const found = nightRecords.findLast(({ record }) => record.event === "measure" && record.phase === phase);
    if (found?.record.commit === undefined || found.record.tests === undefined) return undefined;
    return { commit: found.record.commit, commitUrl: `${github}/commit/${found.record.commit}`, tests: found.record.tests, evidence: ledgerLink(found.line) };
  };
  const before = measure("before");
  const after = measure("after");
  const costRecord = nightRecords.findLast(({ record }) => record.event === "cost");
  const cost = costRecord?.record.usd === undefined || costRecord.record.provider === undefined ? undefined : { usd: costRecord.record.usd, provider: costRecord.record.provider, evidence: ledgerLink(costRecord.line) };
  const stop = nightRecords.findLast(({ record }) => record.event === "stop");
  const runTime = measureRunTime(records);

  const ended = new Set(nightRecords.flatMap(({ record }) => (record.event === "item-end" && record.key !== undefined ? [record.key] : [])));
  const unfinished: UnfinishedFact[] = [];
  for (const { line, record } of nightRecords) {
    if (record.event !== "item-start" || record.key === undefined || record.itemId === undefined || ended.has(record.key)) continue;
    if (unfinished.some(({ key }) => key === record.key)) continue;
    const opened = resultOf(record.itemId, "open-pr")?.result as { number?: number } | undefined;
    unfinished.push({
      itemId: record.itemId,
      key: record.key,
      ...(opened?.number === undefined ? {} : { pullRequest: { number: opened.number, url: `${github}/pull/${String(opened.number)}` } }),
      evidence: ledgerLink(line),
    });
  }

  const counts = {
    merged: items.filter(({ outcome }) => outcome === "merged").length,
    parked: items.filter(({ outcome }) => outcome === "parked").length,
    gaveUp: items.filter(({ outcome }) => outcome === "gave-up").length,
    unfinished: unfinished.length,
    crashes: crashes.length,
    resumes: resumes.length,
    pauses: pauses.length,
    items: items.length,
  };
  const base = {
    night: options.night,
    fork,
    counts,
    items,
    unfinished,
    ...(stop?.record.reason === undefined ? {} : { stopReason: stop.record.reason }),
    crashes,
    pauses,
    resumes,
    measures: { ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) },
    ...(cost === undefined ? {} : { cost }),
    ...(runTime === undefined ? {} : { ranMinutes: minutesOf(runTime.ranMs), runs: runTime.runs, restarts: runTime.restarts }),
    ledger: { text: "ledger", link: "ledger.jsonl" },
    log: { text: "night.log", link: "night.log" },
  };
  return { ...base, ...allowed(base) };
}

/** The links, numbers, commits and pull requests the facts hold: nothing else may appear in the letter. */
function allowed(value: unknown): Pick<LetterFacts, "links" | "numbers" | "shas" | "pullRequests"> {
  const links = new Set<string>();
  const numbers = new Set<string>();
  const shas = new Set<string>();
  const pulls = new Set<number>();
  const walk = (entry: unknown, key: string): void => {
    if (typeof entry === "number") {
      numbers.add(String(entry));
      if (key === "number") pulls.add(entry);
    } else if (typeof entry === "string") {
      if (key === "link" || key === "url" || key === "commitUrl") links.add(entry);
      else if (/^[0-9a-f]{40}$/.test(entry)) shas.add(entry);
      else for (const match of entry.matchAll(/\d+(?:\.\d+)?/g)) numbers.add(match[0]);
    } else if (Array.isArray(entry)) {
      for (const item of entry) walk(item, key);
    } else if (typeof entry === "object" && entry !== null) {
      for (const [name, item] of Object.entries(entry)) walk(item, name);
    }
  };
  walk(value, "");
  return { links: [...links], numbers: [...numbers], shas: [...shas], pullRequests: [...pulls] };
}
