import { describe, expect, it, vi } from "vitest";

import { toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type {
  HarnessCompactContext,
  HarnessCompactionCallRequest,
} from "#shared/harness-definition.js";

import { extractPreviousCheckpoint } from "./default-engine.js";
import {
  referenceCompaction as referenceCompactionHarness,
  type ReferenceCompactionOptions,
} from "./reference.js";

const referenceCompaction = (options?: ReferenceCompactionOptions) => {
  const harness = referenceCompactionHarness(options);
  return (ctx: HarnessCompactContext) => harness.layers[0]!.compact!(ctx, async () => undefined);
};

const summaryOf = (messages: readonly EveModelMessage[]) =>
  extractPreviousCheckpoint(toAiSdkMessages(messages)).previousCheckpoint!;

const user = (text: string): EveModelMessage => ({
  content: text,
  kind: "user",
  role: "user",
});
const answer = (text: string): EveModelMessage => ({
  content: [{ text, type: "text" }],
  role: "assistant",
});
const kindOf = (message: EveModelMessage) => message.kind;
const filler = "Alice reviewed the quarterly numbers. ".repeat(400);

function context(options: {
  readonly getSandbox?: HarnessCompactContext["getSandbox"];
  readonly history: readonly EveModelMessage[];
  readonly recompacting?: boolean;
  readonly requested?: boolean;
  readonly tokens?: number;
  readonly summary?: string;
  readonly window?: number;
}): HarnessCompactContext {
  const call = vi.fn(async (_request: HarnessCompactionCallRequest) => ({
    finishReason: "stop",
    messages: [answer(options.summary ?? "SUMMARY")],
    text: options.summary ?? "SUMMARY",
  }));
  return {
    abortSignal: new AbortController().signal,
    call,
    channel: { kind: "unknown", metadata: {} },
    estimate: (messages) => estimateTokens(toAiSdkMessages(messages)),
    fixedTokens: 0,
    getHistory: async () => [...options.history],
    getInstructions: async () => [],
    getPromptMessages: async () => undefined,
    ...(options.getSandbox !== undefined && { getSandbox: options.getSandbox }),
    getTasks: async () => undefined,
    getTools: async () => ({}),
    input: "",
    model: {
      contextWindowTokens: options.window ?? 100_000,
      id: "gpt-5",
      provider: "openai.responses",
    },
    now: new Date(0),
    overflow: false,
    requested: options.requested ?? true,
    session: { id: "session/1" } as never,
    tokens: options.tokens ?? options.window ?? 100_000,
    tuning: { estimateRatio: 1, recompacting: options.recompacting ?? false, summaryRatio: 1 },
    turn: null,
    view: {} as never,
  };
}

function sandbox(input: Parameters<typeof mockSandbox>[0] = {}) {
  const box = mockSandbox(input);
  const getSandbox = vi.fn<NonNullable<HarnessCompactContext["getSandbox"]>>(
    async () => box.session as never,
  );
  return { box, files: box.files, getSandbox };
}

const history: EveModelMessage[] = [
  user("What did Alice report?"),
  {
    content: [{ callId: "c1", input: { id: "A-17" }, toolName: "lookup", type: "tool-call" }],
    role: "assistant",
  },
  {
    content: [
      {
        callId: "c1",
        output: "ticket A-17 is open",
        outputKind: "text",
        toolName: "lookup",
        type: "tool-result",
      },
    ],
    role: "tool",
  },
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
    const summary = summaryOf(kept!);
    expect(summary).toContain("SUMMARY");
    expect(summary).toContain(`- ${path} (`);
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

    const next = (kept: readonly EveModelMessage[]) => [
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
    expect(summaryOf(third!).match(/session_1-\d\.md/g)).toHaveLength(3);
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
    let kept: readonly EveModelMessage[] | undefined;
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

  it("returns the clean summary when there is no sandbox", async () => {
    const withoutAccessor = await referenceCompaction()(context({ history }));
    const withoutSandbox = await referenceCompaction()(
      context({ getSandbox: async () => undefined, history }),
    );

    for (const kept of [withoutAccessor, withoutSandbox]) {
      expect(summaryOf(kept!)).toBe("SUMMARY");
    }
  });

  it("warns once per session that nothing was saved for want of an open sandbox", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const strategy = referenceCompaction();
      for (let turn = 0; turn < 3; turn += 1) {
        await strategy(context({ getSandbox: async () => undefined, history }));
      }
      const unsaved = warn.mock.calls.filter((call) => String(call[0]).includes("were not saved"));
      expect(unsaved).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("returns the clean summary when the sandbox write throws", async () => {
    const { box } = sandbox();
    const getSandbox = async () =>
      ({
        ...box.session,
        writeTextFile: async () => {
          throw new Error("disk full");
        },
      }) as never;

    const kept = await referenceCompaction()(context({ getSandbox, history }));

    expect(summaryOf(kept!)).toBe("SUMMARY");
  });

  it("returns the clean summary when the sandbox cannot be opened", async () => {
    const getSandbox = async () => {
      throw new Error("no capacity");
    };

    const kept = await referenceCompaction({ ensureSandbox: true })(
      context({ getSandbox, history }),
    );

    expect(summaryOf(kept!)).toBe("SUMMARY");
  });

  it("starts a sandbox that is not open only when ensureSandbox is set", async () => {
    const quiet = sandbox();
    await referenceCompaction()(context({ getSandbox: quiet.getSandbox, history }));
    expect(quiet.getSandbox).toHaveBeenCalledWith({ start: false });

    const eager = sandbox();
    await referenceCompaction({ ensureSandbox: true })(
      context({ getSandbox: eager.getSandbox, history }),
    );
    expect(eager.getSandbox).toHaveBeenCalledWith({ start: true });
  });

  it("tells the model to inspect the file without naming a tool", async () => {
    const { files, getSandbox } = sandbox();
    const kept = await referenceCompaction()(context({ getSandbox, history }));

    const summary = summaryOf(kept!);
    expect(summary).toContain("inspect the relevant file");
    expect(summary).not.toMatch(/read_file|bash|grep|sed/);
    expect(files.size).toBe(1);
  });

  it("caps each tool output so one huge result keeps the other messages in the file", async () => {
    const { files, getSandbox } = sandbox();
    const huge = "x".repeat(2_000_000);
    const long: EveModelMessage[] = [
      user("Start."),
      {
        content: [{ callId: "c9", input: {}, toolName: "dump", type: "tool-call" }],
        role: "assistant",
      },
      {
        content: [
          {
            callId: "c9",
            output: `${huge}TAIL-MARK`,
            outputKind: "text",
            toolName: "dump",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
      answer("The first answer survives."),
      ...Array.from({ length: 6 }, (_, index): EveModelMessage[] => [
        user(`Follow-up ${index}.`),
        answer(`Reply ${index}.`),
      ]).flat(),
      answer(filler),
      user("Now."),
    ];

    await referenceCompaction()(context({ getSandbox, history: long }));

    const [content] = [...files.values()];
    expect(content).toContain("The first answer survives.");
    expect(content).toContain("TAIL-MARK");
    expect(content!.length).toBeLessThan(200_000);
  });

  it("drops an earlier path that is no longer in the sandbox and keeps numbering up", async () => {
    const { box, files, getSandbox } = sandbox();
    const strategy = referenceCompaction();
    const first = await strategy(context({ getSandbox, history }));
    await box.session.removePath({ force: true, path: "/tmp/.eve/compaction/session_1-1.md" });

    const second = await strategy(
      context({
        getSandbox,
        history: [...first!, answer(filler), user("Later.")],
        recompacting: true,
      }),
    );

    const summary = summaryOf(second!);
    expect(summary).not.toContain("session_1-1.md");
    expect(summary).toContain("session_1-2.md");
    expect([...files.keys()]).toEqual(["/tmp/.eve/compaction/session_1-2.md"]);
  });

  it("removes the oldest saved transcripts when the directory is over 100 files", async () => {
    const initialFiles = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [`/tmp/.eve/compaction/other-${index}.md`, "old"]),
    );
    const { files, getSandbox } = sandbox({ initialFiles });

    await referenceCompaction()(context({ getSandbox, history }));

    expect(files.size).toBe(100);
    expect(files.has("/tmp/.eve/compaction/session_1-1.md")).toBe(true);
    expect(files.has("/tmp/.eve/compaction/other-0.md")).toBe(false);
  });

  it("does not list or start a sandbox when the compaction is not due", async () => {
    const { getSandbox } = sandbox();

    const kept = await referenceCompaction({ ensureSandbox: true })(
      context({ getSandbox, history, requested: false, tokens: 10 }),
    );

    expect(kept).toBeUndefined();
    expect(getSandbox).not.toHaveBeenCalled();
  });

  it("leaves a path out of the summary when saving evicted its file", async () => {
    const { box, files, getSandbox } = sandbox();
    const strategy = referenceCompaction();
    const first = await strategy(context({ getSandbox, history }));
    for (let index = 0; index < 99; index += 1) {
      await box.session.writeTextFile({
        content: "old",
        path: `/tmp/.eve/compaction/other-${index}.md`,
      });
    }

    const second = await strategy(
      context({
        getSandbox,
        history: [...first!, answer(filler), user("Later.")],
        recompacting: true,
      }),
    );

    const summary = summaryOf(second!);
    expect(files.has("/tmp/.eve/compaction/session_1-1.md")).toBe(false);
    expect(summary).not.toContain("session_1-1.md");
    expect(summary).toContain("session_1-2.md");
  });
});
