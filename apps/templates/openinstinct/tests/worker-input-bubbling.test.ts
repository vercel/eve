import type * as Eve from "eve";
import type * as RuntimeContext from "../node_modules/eve/dist/src/context/container.js";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import browserAgent from "@agent/subagents/browser-agent/agent";
import { dynamicContextFor, evaluateDynamic } from "@tests/helpers/dynamic";

vi.mock("eve", async (importOriginal) => ({
  ...(await importOriginal<typeof Eve>()),
  defineDynamic: <T>(fn: T) => fn,
}));

interface ModelMetadataProvider {
  readonly contextWindowTokens: number;
  readonly provider: string;
  readonly providerModelId: string;
}

interface ModelMetadataEntry {
  readonly providers: readonly ModelMetadataProvider[];
  readonly slug: string;
}

interface ModelMetadataSnapshot {
  readonly fetchedAt: null;
  readonly kind: "eve-model-metadata";
  readonly models: readonly ModelMetadataEntry[];
  readonly providerAliases: Record<string, never>;
  readonly version: number;
}

type BrowserAgentResult =
  typeof browserAgent extends Eve.DynamicSentinel<
    infer TResult,
    Eve.DynamicContext
  >
    ? TResult
    : never;

interface NormalizeDynamicSubagentInput {
  readonly modelMetadata: () => Promise<ModelMetadataSnapshot>;
  readonly name: string;
  readonly state: InstanceType<typeof ContextContainer>;
  readonly value: BrowserAgentResult;
}

interface DynamicSubagentConfigModule {
  readonly normalizeDynamicSubagentAgentConfig: (
    input: NormalizeDynamicSubagentInput
  ) => Promise<{ readonly model?: { readonly id: string } }>;
}

const eveEntryUrl = import.meta.resolve("eve");
const subagentConfigPath = [
  "./subagents/dynamic-agent-config.js",
  "./runtime/subagents/dynamic-agent-config.js",
]
  .map((relative) => new URL(relative, eveEntryUrl).pathname)
  .find((candidate) => existsSync(candidate));
if (subagentConfigPath === undefined) {
  throw new Error("Could not resolve Eve dynamic-agent-config module.");
}

// Use the same normalization boundary as real delegation; calling the authored
// resolver alone does not validate which fields Eve accepts at runtime.
const { normalizeDynamicSubagentAgentConfig } =
  await vi.importActual<DynamicSubagentConfigModule>(subagentConfigPath);
const { ContextContainer } = await vi.importActual<typeof RuntimeContext>(
  new URL("./context/container.js", eveEntryUrl).pathname
);

describe("worker input bubbling", () => {
  it("keeps native questions disabled inside browser workers", () => {
    expect(
      existsSync("agent/subagents/browser-agent/tools/ask_question.ts")
    ).toBe(false);
  });

  it("accepts the selected browser worker through Eve's runtime normalization", async () => {
    const worker = await evaluateDynamic(
      browserAgent,
      dynamicContextFor({
        channel: { kind: "channel:linq", metadata: {} },
        sessionId: "worker-test",
      })
    );
    await expect(
      normalizeDynamicSubagentAgentConfig({
        modelMetadata: async () => ({
          fetchedAt: null,
          kind: "eve-model-metadata",
          models: [
            {
              providers: [
                {
                  contextWindowTokens: 128_000,
                  provider: "meta",
                  providerModelId: "muse-spark-1.3",
                },
              ],
              slug: "meta/muse-spark-1.3",
            },
          ],
          providerAliases: {},
          version: 1,
        }),
        name: "browser-agent",
        value: worker,
        state: new ContextContainer(),
      })
    ).resolves.toMatchObject({ model: { id: "meta/muse-spark-1.3" } });
  });

  it("ends the worker turn and routes the answer through its task id", () => {
    const instructions = readFileSync(
      "agent/instructions/content/role/interactive.md",
      "utf8"
    );
    const workerInstructions = readFileSync(
      "agent/subagents/browser-agent/instructions.md",
      "utf8"
    );

    expect(instructions).toContain(
      "continue that worker with its `run_browser` `taskId`"
    );
    expect(instructions).toContain(
      "Before surfacing a `Needs user input:` blocker"
    );
    expect(instructions).toContain(
      "confirm the worker explicitly reported checking compatible vault items"
    );
    expect(workerInstructions).toContain(
      "Before returning `Needs user input:` or `Needs vault setup:`"
    );
    expect(workerInstructions).toContain("select the relevant compatible item");
    expect(workerInstructions).toContain(
      "structured completion tool Eve supplies"
    );
    expect(workerInstructions).toContain(
      "Follow the structured completion tool's instructions"
    );
  });
});
