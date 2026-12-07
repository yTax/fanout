import type { Config } from "@fanout/shared";
import type { Pricing } from "./cost.ts";
import type { WorkerBackend } from "./opencode/types.ts";

/**
 * Prices for workers, used when OpenCode reports no cost for a session (as it does for
 * subscription plans). A price set on the worker in the config wins over the OpenCode catalog.
 */
export class PriceBook {
  private catalog = new Map<string, Pricing>();
  private loading: Promise<void> | null = null;

  constructor(
    private readonly backend: WorkerBackend,
    private readonly config: Config,
  ) {}

  /** Loads the catalog once; later calls wait for the same load. Failures leave it empty. */
  load(): Promise<void> {
    this.loading ??= this.backend
      .listModels()
      .then((models) => {
        for (const m of models) {
          if (m.inputPerMTok === null || m.outputPerMTok === null) continue;
          if (m.inputPerMTok === 0 && m.outputPerMTok === 0) continue;
          this.catalog.set(m.ref, {
            inputPerMTok: m.inputPerMTok,
            outputPerMTok: m.outputPerMTok,
            cacheReadPerMTok: m.cacheReadPerMTok,
            cacheWritePerMTok: m.cacheWritePerMTok,
          });
        }
      })
      .catch(() => {});
    return this.loading;
  }

  /** Pricing for a configured worker name, or null when neither config nor catalog has one. */
  for(worker: string): Pricing | null {
    const w = this.config.workers.models[worker];
    if (!w) return null;
    if (w.inputPerMTok !== undefined && w.outputPerMTok !== undefined) {
      return { inputPerMTok: w.inputPerMTok, outputPerMTok: w.outputPerMTok };
    }
    return this.catalog.get(w.model) ?? null;
  }
}
