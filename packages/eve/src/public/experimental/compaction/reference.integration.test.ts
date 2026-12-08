import { describe, expect, it } from "vitest";

import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { createSandboxEnvironmentHarness } from "#internal/testing/sandbox-provider-harness.js";
import { useTemporaryDirectories } from "#internal/testing/use-temporary-app-roots.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { type CompactionContext, withCompactionInternals } from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";
import type { SandboxSession } from "#shared/sandbox-session.js";

import { referenceCompaction } from "./reference.js";

const createScratchDirectory = useTemporaryDirectories();

const user = (text: string): StoredHistoryMessage => ({
  content: text,
  kind: "user",
  role: "user",
});
const answer = (text: string): StoredHistoryMessage => ({
  content: [{ text, type: "text" }],
  role: "assistant",
});
const filler = "Alice reviewed the quarterly numbers. ".repeat(400);

function context(
  history: readonly StoredHistoryMessage[],
  sandbox: SandboxSession,
  recompacting: boolean,
): CompactionContext {
  return withCompactionInternals(
    {
      abortSignal: new AbortController().signal,
      call: async () => ({ finishReason: "stop", messages: [answer("SUMMARY")], text: "SUMMARY" }),
      estimate: estimateTokens,
      fixedTokens: 0,
      getSandbox: async () => sandbox,
      history: [...history],
      model: { contextWindowTokens: 100_000, modelId: "gpt-5", provider: "openai.responses" },
      overflow: false,
      requested: true,
      session: { id: "session-1" },
      tokens: 100_000,
    },
    { recompacting },
  );
}

describe("referenceCompaction() in a real local sandbox", () => {
  it("saves a transcript, lists it, and drops its path from the summary once the file is gone", async () => {
    const appRoot = await createScratchDirectory("eve-reference-compaction-");
    const provider = createSandboxEnvironmentHarness(JustBashSandbox.environment({}));
    await provider.prepare({ appRoot });
    const { sandbox } = await provider.openSession({ appRoot, sandboxName: "session-1" });
    const strategy = referenceCompaction();
    const first = await strategy(
      context([user("What did Alice report?"), answer(filler), user("Now.")], sandbox, false),
    );

    const firstPath = "/tmp/.eve/compaction/session-1-1.md";
    expect(JSON.stringify(first)).toContain(firstPath);
    expect(await sandbox.readTextFile({ path: firstPath })).toContain("What did Alice report?");

    await sandbox.removePath({ force: true, path: firstPath });
    const second = await strategy(
      context([...first!, answer(filler), user("Later.")], sandbox, true),
    );

    expect(JSON.stringify(second)).not.toContain("session-1-1.md");
    expect(JSON.stringify(second)).toContain("session-1-2.md");
    expect(await sandbox.readTextFile({ path: "/tmp/.eve/compaction/session-1-2.md" })).toContain(
      "Alice reviewed",
    );
  });
});
