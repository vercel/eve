import type { Harness } from "../../core/harness.ts";
import { agentBudgetEnv } from "../agent-deadline.ts";
import { prepareCliBundle } from "./prepare.ts";
import {
  cliProtocol,
  GATEWAY_BASE_URL,
  shellQuote,
  validateModel,
  validateOptions,
  type CliName,
  type CliOptions,
} from "./plan.ts";

export function createCliHarness(
  name: "hermes" | "pi" | "opencode" | "codex",
  options: { version: string; baseUrl?: string; reasoning: string },
): Harness {
  const supported = validateOptions(name, options);
  const pinned = { ...options };
  return {
    // Results are keyed by harness name everywhere (jobs, store, comparisons); the pinned
    // version lives in provenance.version like every other harness.
    name,
    prepare: async (ctx) => {
      validateModel(ctx.model);
      const bundle = await prepareCliBundle(supported, pinned, ctx);
      const settings = {
        version: pinned.version,
        reasoning: pinned.reasoning,
        baseUrl: pinned.baseUrl ?? GATEWAY_BASE_URL,
        // A pi baseline on another wire API is not comparable: caching and thinking differ.
        protocol: cliProtocol(supported, ctx.model),
        nodeVersion: String(bundle.provenance?.nodeVersion ?? ""),
        usageSemantics: 2,
      };
      return {
        ...bundle,
        provenance: { ...bundle.provenance, model: ctx.model, ...settings },
        settings,
      };
    },
    command: (ctx) =>
      `exec ${shellQuote(`${ctx.installDir}/arch/node`)} ${shellQuote(`${ctx.installDir}/pi/runner.ts`)}`,
    env: (ctx) => {
      validateModel(ctx.model);
      return {
        EVE_BENCH_CLI_NAME: name,
        EVE_BENCH_CLI_OPTIONS: JSON.stringify(pinned),
        EVE_BENCH_CLI_CONTEXT: JSON.stringify(ctx),
        ...agentBudgetEnv(ctx),
      };
    },
  };
}

export type { CliName, CliOptions };
