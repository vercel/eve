import { describe, expect, it } from "vitest";

import { toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { createSandboxEnvironmentHarness } from "#testing/sandbox/sandbox-provider-harness.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type { Harness, HarnessCompactContext } from "#shared/harness-definition.js";
import type { SandboxSession } from "#shared/sandbox-session.js";

import { referenceCompaction } from "./reference.js";

const createScratchDirectory = useTemporaryDirectories();

const user = (text: string): EveModelMessage => ({
  content: text,
  kind: "user",
  role: "user",
});
const answer = (text: string): EveModelMessage => ({
  content: [{ text, type: "text" }],
  role: "assistant",
});
const filler = "Alice reviewed the quarterly numbers. ".repeat(400);

const run = (harness: Harness, ctx: HarnessCompactContext) =>
  harness.layers[0]!.compact!(ctx, async () => undefined);

function context(
  history: readonly EveModelMessage[],
  sandbox: SandboxSession,
  recompacting: boolean,
): HarnessCompactContext {
  return {
    abortSignal: new AbortController().signal,
    call: async () => ({ finishReason: "stop", messages: [answer("SUMMARY")], text: "SUMMARY" }),
    channel: { kind: "unknown", metadata: {} },
    estimate: (messages) => estimateTokens(toAiSdkMessages(messages)),
    fixedTokens: 0,
    getHistory: async () => [...history],
    getInstructions: async () => [],
    getPromptMessages: async () => undefined,
    getSandbox: async () => sandbox,
    getTasks: async () => undefined,
    getTools: async () => ({}),
    input: "",
    model: { contextWindowTokens: 100_000, id: "gpt-5", provider: "openai.responses" },
    now: new Date(0),
    overflow: false,
    requested: true,
    session: { id: "session-1" } as never,
    tokens: 100_000,
    tuning: { estimateRatio: 1, recompacting, summaryRatio: 1 },
    turn: null,
    view: {} as never,
  };
}

describe("referenceCompaction() in a real local sandbox", () => {
  it("saves a transcript, lists it, and drops its path from the summary once the file is gone", async () => {
    const appRoot = await createScratchDirectory("eve-reference-compaction-");
    const provider = createSandboxEnvironmentHarness(JustBashSandbox.environment({}));
    await provider.prepare({ appRoot });
    const { sandbox } = await provider.openSession({ appRoot, sandboxName: "session-1" });
    const strategy = referenceCompaction();
    const first = await run(
      strategy,
      context([user("What did Alice report?"), answer(filler), user("Now.")], sandbox, false),
    );

    const firstPath = "/tmp/.eve/compaction/session-1-1.md";
    expect(JSON.stringify(first)).toContain(firstPath);
    expect(await sandbox.readTextFile({ path: firstPath })).toContain("What did Alice report?");

    await sandbox.removePath({ force: true, path: firstPath });
    const second = await run(
      strategy,
      context([...first!, answer(filler), user("Later.")], sandbox, true),
    );

    expect(JSON.stringify(second)).not.toContain("session-1-1.md");
    expect(JSON.stringify(second)).toContain("session-1-2.md");
    expect(await sandbox.readTextFile({ path: "/tmp/.eve/compaction/session-1-2.md" })).toContain(
      "Alice reviewed",
    );
  });
});
