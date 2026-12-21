/**
 * Reading what Tirion said after a round. Its structured result is a JSON final answer, checked here,
 * because `--output-schema` is refused for this provider (FINDINGS, spike 7). It is only a claim: the
 * check step tests every part of it.
 */
import { z } from "zod";
import { scribeReportSchema, type ScribeReport } from "../schemas.ts";
import { firstFencedBlock } from "../text.ts";
import type { TirionResult } from "../tirion-result.ts";

/** The JSON Schema shown to Tirion in its prompt. Kept to plain keywords any model can follow. */
export const SCRIBE_REPORT_JSON_SCHEMA = z.toJSONSchema(scribeReportSchema, { unrepresentable: "any" });

/** Every balanced top-level `{...}` in `text`, in order. Braces inside JSON strings are skipped. */
export function jsonObjects(text: string): string[] {
  const found: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"' && depth > 0) inString = true;
    else if (char === "{") {
      if (depth === 0) start = index;
      depth += 1;
    } else if (char === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0) found.push(text.slice(start, index + 1));
    }
  }
  return found;
}

/**
 * The report in a final answer, with or without a Markdown fence around it, or undefined. Tirion's final
 * text can hold the answer more than once (seen in a real run), so each complete JSON object is tried, the
 * last first.
 */
export function parseScribeAnswer(finalText: string): ScribeReport | undefined {
  const candidates = [firstFencedBlock(finalText, ["json"]), finalText.trim(), ...jsonObjects(finalText).reverse()];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === "") continue;
    try {
      const parsed = scribeReportSchema.safeParse(JSON.parse(candidate));
      if (parsed.success) return parsed.data;
    } catch {
      // Try the next way of finding the JSON.
    }
  }
  return undefined;
}

/** The model's usage limit was reached. Not a failure: the item waits, then the same session continues. */
export class UsageLimitPause extends Error {
  override readonly name = "UsageLimitPause";
  /** When the limit resets, if Tirion said. */
  readonly resumeAt: string | undefined;
  constructor(message: string, resumeAt: string | undefined) {
    super(message);
    this.resumeAt = resumeAt;
  }
}

const LIMIT = /usage limit|rate[ -]limit|limit (?:was |has been )?reached|hit your limit|too many requests|quota exceeded|out of (?:usage|credits)/i;
/** Claude Code's older form: `Claude AI usage limit reached|<unix seconds>`. */
const EPOCH = /\|(\d{10})\b/;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/;
const RELATIVE = /(?:in|after)\s+(\d+)\s*(second|minute|hour)s?/i;
const UNIT_MS = { second: 1_000, minute: 60_000, hour: 3_600_000 } as const;

/**
 * A pause, if a failed run says it hit a usage limit. Untested against a real limit: Tirion's help does not
 * document the wording, so this looks for it in the error and the final text, and only when the run failed.
 */
export function detectUsageLimit(result: TirionResult, now: Date = new Date()): UsageLimitPause | undefined {
  if (result.exitCode === 0) return undefined;
  return usageLimitFromText([result.error ?? "", result.finalText, result.exitClassification].join("\n"), now);
}

/** A pause if `text` says a usage limit was reached, with the reset time when the text gives one. */
export function usageLimitFromText(text: string, now: Date = new Date(), resetsAtSeconds?: number): UsageLimitPause | undefined {
  if (!LIMIT.test(text) && resetsAtSeconds === undefined) return undefined;
  const iso = ISO.exec(text)?.[0];
  const epoch = EPOCH.exec(text)?.[1];
  let resumeAt: string | undefined;
  if (resetsAtSeconds !== undefined) resumeAt = new Date(resetsAtSeconds * 1_000).toISOString();
  else if (epoch !== undefined) resumeAt = new Date(Number(epoch) * 1_000).toISOString();
  else if (iso !== undefined && !Number.isNaN(Date.parse(iso))) resumeAt = new Date(iso).toISOString();
  else {
    const relative = RELATIVE.exec(text);
    const unit = relative?.[2]?.toLowerCase() as keyof typeof UNIT_MS | undefined;
    if (relative?.[1] !== undefined && unit !== undefined) resumeAt = new Date(now.getTime() + Number(relative[1]) * UNIT_MS[unit]).toISOString();
  }
  return new UsageLimitPause(`Model usage limit reached${resumeAt === undefined ? "; no reset time was given" : `; it resets at ${resumeAt}`}`, resumeAt);
}
