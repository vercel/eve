import { join } from "node:path";
import extension from "../extension.ts";
import type { GoalOperationId, GoalsHost, GoalStore, GoalTransport, GoalTurn } from "./host.ts";
import { createFileGoalStore } from "./stores/file.ts";

export const NOOP_GOAL_TRANSPORT: GoalTransport = {
  async post() {
    return { id: `noop-${Date.now()}` };
  },
  async reply() {
    return { id: `noop-${Date.now()}` };
  },
};

export interface LocalGoalsHostOptions {
  readonly store?: GoalStore;
  readonly dir?: string;
  readonly ownerHandle?: string;
  readonly ownerUserId?: string;
  readonly transport?: GoalTransport;
}

export function createLocalGoalsHost(options: LocalGoalsHostOptions = {}): GoalsHost {
  const store =
    options.store ?? createFileGoalStore(options.dir ?? join(process.cwd(), ".eve", "goals"));
  const ownerHandle = options.ownerHandle ?? "local";
  const ownerUserId = options.ownerUserId ?? "local";
  const transport = options.transport ?? NOOP_GOAL_TRANSPORT;

  return {
    async turnOf(ctx): Promise<GoalTurn> {
      const sessionId = ctx.session.id;
      const found = sessionId ? await store.findSession(sessionId) : null;
      return {
        row: { id: "local", profile: "local", ownerHandle, role: "orchestrator" },
        owner: { userId: ownerUserId, handle: ownerHandle, scopeId: "local" },
        actor: ownerHandle,
        deployment: undefined,
        sessionId,
        channel: undefined,
        threadId: undefined,
        goalSlug: found?.goalSlug,
      };
    },
    async findAgent() {
      return { id: "local", profile: "local", ownerHandle, role: "orchestrator" };
    },
    transportFor() {
      return transport;
    },
    async verifierActor() {
      return undefined;
    },
    runtime() {
      return undefined;
    },
    async runOperation(id: GoalOperationId, input: unknown): Promise<Record<string, unknown>> {
      const data = (input ?? {}) as Record<string, unknown>;
      if (id === "goal.create") {
        const slug = typeof data.startKey === "string" ? data.startKey : `goal-${Date.now()}`;
        const budgetUsd = typeof data.budgetUsd === "number" ? data.budgetUsd : 1;
        const created = await store.create({
          slug,
          goal: String(data.goal ?? ""),
          ownerUserId,
          budgetUsdMicros: Math.round(budgetUsd * 1_000_000),
          maxExperiments: typeof data.maxExperiments === "number" ? data.maxExperiments : null,
          repo: typeof data.repo === "string" ? data.repo : null,
          metricCmd: typeof data.metricCmd === "string" ? data.metricCmd : null,
        });
        return { slug: created.slug, state: created.state };
      }
      const slug = String(data.slug ?? "");
      if (id === "goal.stop") {
        const halted = await store.halt(slug, "canceled", "Stopped via goal.stop");
        return { state: halted?.state ?? "canceled" };
      }
      if (id === "goal.complete") {
        const halted = await store.halt(slug, "completed", "Completed via goal.complete");
        return { state: halted?.state ?? "completed" };
      }
      if (id === "goal.budget.update") {
        const budgetUsd = typeof data.budgetUsd === "number" ? data.budgetUsd : 1;
        const updated = await store.updateBudget(slug, Math.round(budgetUsd * 1_000_000));
        return { slug, state: updated?.state ?? "running", budgetUsd };
      }
      throw new Error(`Unsupported goal operation: ${String(id)}`);
    },
    enforcement: {
      ledger: store,
      async halt(slug, terminal, reason) {
        return store.halt(slug, terminal, reason);
      },
      transportFor() {
        return transport;
      },
      ownerHandleFor() {
        return ownerHandle;
      },
      readUsage() {
        return null;
      },
    },
  };
}

let cachedDefaultHost: GoalsHost | undefined;

export function resolveGoalsHost(): GoalsHost {
  const configured = extension.config?.host;
  if (configured) return configured;
  if (!cachedDefaultHost) {
    cachedDefaultHost = createLocalGoalsHost({ dir: extension.config?.dir });
  }
  return cachedDefaultHost;
}
