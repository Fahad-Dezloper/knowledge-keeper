/**
 * Historian -> Skeptic as one Omega app run with a real handoff: the Historian replies with its dossier and
 * calls `omega_handoff`, Omega routes the run to the Skeptic with the whole transcript, and `runJson`
 * holds the Skeptic's reply to its verdict schema. Code then reads the Historian's dossier from the
 * transcript and refuses the result if the handoff did not happen.
 */
import { createOmega, ProviderRegistry, type Message, type ModelProvider, type TraceSink } from "@future-agi/omega-core";
import { UsageLimitPause } from "../scribe/report.ts";
import { dossierSchema, type Dossier } from "../schemas.ts";
import { createHistorian, HISTORIAN_ID } from "./historian.ts";
import { buildPacket, type InvestigationInput } from "./packet.ts";
import { createSkeptic, SKEPTIC_ID, skepticVerdictsSchema, type SkepticVerdicts } from "./skeptic.ts";

export interface CrewModels {
  readonly historian: ModelProvider;
  readonly skeptic: ModelProvider;
  /** The providers registered in Omega's registry. Built from the two above when absent. */
  readonly registry?: ProviderRegistry;
}

export interface Investigation {
  readonly dossier: Dossier;
  readonly verdicts: SkepticVerdicts;
  /** The agents in the order they ran, as Omega reports it. */
  readonly handoffChain: readonly string[];
  readonly models: { readonly historian: string; readonly skeptic: string };
}

export class InvestigationError extends Error {
  override readonly name = "InvestigationError";
}

const HANDOFF_TOOL = "omega_handoff";

function parseJsonText(text: string): unknown {
  const fenced = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/.exec(text);
  return JSON.parse(fenced?.[1] ?? text);
}

/** The Historian's dossier: the text of the message that asked for the handoff, or the handoff's payload. */
export function dossierFromTranscript(messages: readonly Message[]): unknown {
  const asking = messages.find((message) => message.role === "assistant" && (message.toolCalls ?? []).some(({ name }) => name === HANDOFF_TOOL));
  if (asking === undefined) throw new InvestigationError("The Historian did not hand off to the Skeptic");
  const content = typeof asking.content === "string" ? asking.content : "";
  try {
    return parseJsonText(content);
  } catch {
    const call = asking.toolCalls?.find(({ name }) => name === HANDOFF_TOOL);
    const payload = (call?.arguments as { payload?: { dossier?: unknown } } | undefined)?.payload?.dossier;
    if (payload !== undefined) return payload;
    throw new InvestigationError("The Historian's reply was not a JSON dossier");
  }
}

export async function investigate(
  input: InvestigationInput,
  models: CrewModels,
  options: { readonly signal?: AbortSignal; readonly trace?: TraceSink } = {},
): Promise<Investigation> {
  let registry = models.registry;
  if (registry === undefined) {
    registry = new ProviderRegistry();
    registry.register(models.historian);
    if (models.skeptic !== models.historian) registry.register(models.skeptic);
  }
  const app = createOmega({
    providers: registry,
    agents: [createHistorian(models.historian.id), createSkeptic(models.skeptic.id)],
    ...(options.trace === undefined ? {} : { trace: options.trace, autoTracing: false }),
  });
  let result: Awaited<ReturnType<typeof app.runJson>>;
  try {
    result = await app.runJson(HISTORIAN_ID, buildPacket(input), { maxHandoffs: 1, maxRepairs: 1, ...(options.signal ? { signal: options.signal } : {}) });
  } catch (error) {
    // A plan usage limit is a pause, not a failure. Omega may wrap the provider's error, so ask the providers too.
    if (error instanceof UsageLimitPause) throw error;
    const pause = [models.historian, models.skeptic].map((provider) => (provider as { lastPause?: unknown }).lastPause).find((value) => value instanceof UsageLimitPause);
    if (pause !== undefined) throw pause;
    throw error;
  }
  const chain = (result.run.metadata?.["handoffChain"] as readonly string[] | undefined) ?? [];
  if (result.run.agentId !== SKEPTIC_ID || chain.join(">") !== `${HISTORIAN_ID}>${SKEPTIC_ID}`) {
    throw new InvestigationError("The Historian did not hand off to the Skeptic");
  }
  const parsed = dossierSchema.safeParse(dossierFromTranscript(result.run.messages));
  if (!parsed.success) throw new InvestigationError(`The Historian's dossier is not valid: ${parsed.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; ").slice(0, 400)}`);
  if (parsed.data.itemId !== input.item.id) throw new InvestigationError(`The Historian's dossier is for ${parsed.data.itemId}, not ${input.item.id}`);
  return {
    dossier: parsed.data,
    verdicts: skepticVerdictsSchema.parse(result.value),
    handoffChain: chain,
    models: { historian: models.historian.id, skeptic: models.skeptic.id },
  };
}
