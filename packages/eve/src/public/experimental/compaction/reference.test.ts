import { describe, expect, it, vi } from "vitest";

import { estimateTokens } from "#harness/token-estimate.js";
import {
  type CompactionCallRequest,
  type CompactionContext,
  withCompactionInternals,
} from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";

import { referenceCompaction } from "./reference.js";

const user = (text: string): StoredHistoryMessage => ({
  content: text,
  kind: "user",
  role: "user",
});
const answer = (text: string): StoredHistoryMessage => ({
  content: [{ text, type: "text" }],
  role: "assistant",
});
const kindOf = (message: StoredHistoryMessage) => (message as { kind?: string }).kind;
const filler = "Alice reviewed the quarterly numbers. ".repeat(400);

function context(options: {
  readonly getSandbox?: CompactionContext["getSandbox"];
  readonly history: readonly StoredHistoryMessage[];
  readonly recompacting?: boolean;
  readonly summary?: string;
  readonly window?: number;
}) {
  const call = vi.fn(async (_request: CompactionCallRequest) => ({
    messages: [answer(options.summary ?? "SUMMARY")],
    text: options.summary ?? "SUMMARY",
  }));
  const ctx = withCompactionInternals(
    {
      abortSignal: new AbortController().signal,
      call,
      estimate: estimateTokens,
      fixedTokens: 0,
      ...(options.getSandbox !== undefined && { getSandbox: options.getSandbox }),
      history: [...options.history],
      model: {
        contextWindowTokens: options.window ?? 100_000,
        modelId: "gpt-5",
        provider: "openai.responses",
      },
      overflow: false,
      requested: true,
      session: { id: "session/1" },
      tokens: options.window ?? 100_000,
    },
    { recompacting: options.recompacting ?? false },
  );
  return ctx;
}

function sandbox() {
  const files = new Map<string, string>();
  const writeTextFile = vi.fn(async ({ content, path }: { content: string; path: string }) => {
    files.set(path, content);
  });
  return { files, getSandbox: async () => ({ writeTextFile }) as never, writeTextFile };
}

const history = [
  user("What did Alice report?"),
  {
    content: [{ input: { id: "A-17" }, toolCallId: "c1", toolName: "lookup", type: "tool-call" }],
    role: "assistant",
  } as StoredHistoryMessage,
  {
    content: [
      {
        output: { type: "text", value: "ticket A-17 is open" },
        toolCallId: "c1",
        toolName: "lookup",
        type: "tool-result",
      },
    ],
    role: "tool",
  } as StoredHistoryMessage,
  answer(filler),
  user("Now."),
];

describe("referenceCompaction()", () => {
  it("saves the compacted messages in the sandbox and ends the summary with their path", async () => {
    const box = sandbox();
    const kept = await referenceCompaction()(context({ getSandbox: box.getSandbox, history }));

    const path = "/tmp/.eve/compaction/session_1-1.md";
    expect([...box.files.keys()]).toEqual([path]);
    expect(box.files.get(path)).toContain("ticket A-17 is open");
    expect(box.files.get(path)).toContain("A-17");
    const summary = kept!.find((message) => message.role === "assistant") as { content: string };
    expect(summary.content).toContain("SUMMARY");
    expect(summary.content).toContain(`- ${path} (`);
    expect(kept!.at(-1)).toEqual(user("Now."));
  });

  it("keeps the earlier files listed and writes the next one when it compacts again", async () => {
    const box = sandbox();
    const strategy = referenceCompaction({ directory: "/work/saved/" });
    const first = await strategy(context({ getSandbox: box.getSandbox, history }));

    await strategy(
      context({
        getSandbox: box.getSandbox,
        history: [...first!, answer(filler), user("Later.")],
        recompacting: true,
      }),
    );

    expect([...box.files.keys()]).toEqual([
      "/work/saved/session_1-1.md",
      "/work/saved/session_1-2.md",
    ]);
  });

  it("numbers each file once across turns when the summary sits at the bottom", async () => {
    const box = sandbox();
    const strategy = referenceCompaction({ placement: "bottom" });
    const first = await strategy(context({ getSandbox: box.getSandbox, history }));

    const next = (kept: readonly StoredHistoryMessage[]) => [
      ...kept.filter((message) => kindOf(message) !== "execution.continuation"),
      answer(filler),
      user("Later."),
      answer(filler),
      user("Now."),
    ];
    const second = await strategy(
      context({ getSandbox: box.getSandbox, history: next(first!), recompacting: true }),
    );
    const third = await strategy(
      context({ getSandbox: box.getSandbox, history: next(second!), recompacting: true }),
    );

    expect([...box.files.keys()]).toEqual([
      "/tmp/.eve/compaction/session_1-1.md",
      "/tmp/.eve/compaction/session_1-2.md",
      "/tmp/.eve/compaction/session_1-3.md",
    ]);
    const summary = third!.find(
      (message) => message.role === "assistant" && typeof message.content === "string",
    ) as { content: string };
    expect(summary.content.match(/session_1-\d\.md/g)).toHaveLength(3);
    expect(third!.filter((message) => kindOf(message) === "context.compaction")).toHaveLength(1);
  });

  it("does not change the history it was given", async () => {
    const box = sandbox();
    const strategy = referenceCompaction();
    const first = await strategy(context({ getSandbox: box.getSandbox, history }));
    const later = [...first!, answer(filler), user("Later.")];
    const before = JSON.stringify(later);

    await strategy(context({ getSandbox: box.getSandbox, history: later, recompacting: true }));

    expect(JSON.stringify(later)).toBe(before);
  });

  it("budgets the references block so the result stays within the threshold", async () => {
    const box = sandbox();
    const directory = `/saved/${"deep/".repeat(60)}`;
    const strategy = referenceCompaction({ directory, threshold: 0.5 });
    const window = 4_000;
    let kept: readonly StoredHistoryMessage[] | undefined;
    let current = history;
    for (let round = 0; round < 6; round += 1) {
      kept = await strategy(
        context({
          getSandbox: box.getSandbox,
          history: current,
          recompacting: round > 0,
          summary: "Alice reported the numbers. ".repeat(250),
          window,
        }),
      );
      expect(estimateTokens(kept!)).toBeLessThanOrEqual(window * 0.5);
      current = [...kept!, answer(filler), user("Later.")];
    }
    expect(box.files.size).toBe(6);
  });

  it("finds earlier files in a directory with spaces", async () => {
    const box = sandbox();
    const strategy = referenceCompaction({ directory: "/my work/saved" });
    const first = await strategy(context({ getSandbox: box.getSandbox, history }));

    await strategy(
      context({
        getSandbox: box.getSandbox,
        history: [...first!, answer(filler), user("Later.")],
        recompacting: true,
      }),
    );

    expect([...box.files.keys()]).toEqual([
      "/my work/saved/session_1-1.md",
      "/my work/saved/session_1-2.md",
    ]);
  });

  it("keeps the saved transcript within the byte limit when it holds wide characters", async () => {
    const box = sandbox();
    const wide = answer("漢".repeat(5 * 1024 * 1024));
    const long = [user("Start."), wide, answer(filler), user("Now.")];

    await referenceCompaction()(context({ getSandbox: box.getSandbox, history: long }));

    const [content] = [...box.files.values()];
    expect(new TextEncoder().encode(content).byteLength).toBeLessThanOrEqual(10 * 1024 * 1024);
  });

  it("is text compaction that says nothing was saved when there is no sandbox", async () => {
    const withoutAccessor = await referenceCompaction()(context({ history }));
    const withoutSandbox = await referenceCompaction()(
      context({ getSandbox: async () => undefined, history }),
    );

    for (const kept of [withoutAccessor, withoutSandbox]) {
      const summary = kept!.find((message) => message.role === "assistant") as { content: string };
      expect(summary.content).toContain("not saved to a file");
      expect(summary.content).not.toContain("/tmp/.eve/compaction");
    }
  });

  it("says the save failed and keeps the summary when the sandbox write throws", async () => {
    const getSandbox = async () =>
      ({
        writeTextFile: async () => {
          throw new Error("disk full");
        },
      }) as never;

    const kept = await referenceCompaction()(context({ getSandbox, history }));

    const summary = kept!.find((message) => message.role === "assistant") as { content: string };
    expect(summary.content).toContain("SUMMARY");
    expect(summary.content).toContain("could not be saved");
  });

  it("is named reference", () => {
    expect(referenceCompaction().strategyName).toBe("reference");
  });
});
