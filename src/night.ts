import { join } from "node:path";
import { CheckpointStore } from "./checkpoint-store.ts";
import { Ledger } from "./ledger.ts";
import { acquireLock } from "./lock.ts";
import type { ActionContext, Ports } from "./ports.ts";
import { ProcessRegistry, type StoppedRun } from "./process-registry.ts";
import { reconcile, type Reconciled } from "./reconcile.ts";
import { createRedactor } from "./redact.ts";
import { itemIdSchema } from "./schemas.ts";

export interface NightOptions {
  readonly runsDir: string;
  /** The folder name for this night, such as `2026-12-22`. */
  readonly night: string;
  readonly ports: Ports;
  /** Known secret values. They are replaced in everything written under `runsDir`. */
  readonly secrets: readonly (string | undefined)[];
}

export interface Night {
  readonly ledger: Ledger;
  readonly checkpoints: CheckpointStore;
  readonly context: ActionContext;
  /** What opening had to clean up after an earlier process. */
  readonly recovery: {
    readonly reclaimedFrom: number | undefined;
    readonly ledgerLines: number;
    readonly stopped: readonly StoppedRun[];
    readonly reconciled: readonly Reconciled[];
  };
  close(): void;
}

/**
 * Starts or resumes a night. The order matters: take the lock, repair the ledger, stop leftover
 * processes, then ask the outside world about open intents. Only after that may a workflow resume.
 *
 * The lock and the process registry are shared by all nights, so a new night also cleans up an old one.
 */
export async function openNight({ runsDir, night, ports, secrets }: NightOptions): Promise<Night> {
  const redact = createRedactor(secrets);
  const dir = join(runsDir, itemIdSchema.parse(night));
  const lock = acquireLock(runsDir, "night.lock");
  try {
    const ledger = new Ledger(join(dir, "ledger.jsonl"), redact);
    const processes = new ProcessRegistry(join(runsDir, "processes.jsonl"));
    const stopped = await processes.stopLeftovers();
    const context: ActionContext = { git: ports.git, github: ports.github, tirion: ports.tirion, investigator: ports.investigator, processes };
    const reconciled = await reconcile(ledger, context);
    return {
      ledger,
      checkpoints: new CheckpointStore(join(dir, "checkpoints"), redact),
      context,
      recovery: { reclaimedFrom: lock.reclaimedFrom, ledgerLines: ledger.recoveredLines, stopped, reconciled },
      close: () => {
        lock.release();
      },
    };
  } catch (error) {
    lock.release();
    throw error;
  }
}
