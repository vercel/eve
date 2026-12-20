import type { ModelMessage, ToolResultPart } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { ContextContainer, contextStorage } from "#context/container.js";
import { NOOP_ATTACHMENTS } from "#context/core-host.js";
import { SandboxKey, SessionIdKey } from "#context/keys.js";
import { defineState } from "#definitions/authoring/state.js";
import { stackOf } from "#definitions/harness/stack.js";
import {
  hydrateSandboxAttachments,
  stageAttachmentsToSandbox,
  stageToolResultMedia,
} from "#execution/attachments/staging.js";
import { appendTaskContext, writeTaskTable } from "#execution/core/background-tasks.js";
import {
  finalizeToolResultMessages,
  MAX_INLINE_HISTORY_FILE_BYTES,
  MAX_INLINE_HISTORY_RESULT_BYTES,
  projectAndFinalizeToolOutput,
} from "#execution/tool-port/project-tool-output.js";
import { toolCallModelOutput } from "#execution/tool-port/tool-call-io.js";
import { toolModelOutputContext } from "#execution/tool-port/tool-model-output.js";
import {
  authorizationPendingAsJsonObject,
  requestAuthorization,
  type AuthorizationChallenge,
} from "#harness/authorization.js";
import { saveTransition, sessionView } from "#harness/session-machine/commit.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { matchSignIns } from "#harness/session-machine/host-transitions.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession, HarnessToolMap } from "#harness/types.js";
import { defineBuiltinDurableTool } from "#hosts/fenced/durable-tools.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { defineInternalHarness, sandboxAttachmentsHarness } from "#public/internal/index.js";
import { toolOutput, toolOutputPart } from "#public/tools/index.js";
import { utf8ByteLength } from "#shared/bytes.js";
import {
  defineHarness,
  HARNESS_STAGE,
  isHarness,
  type HarnessDefinition,
} from "#shared/harness-definition.js";
import { pngBytes } from "#testing/channel-fixtures/media-fixtures.js";
import { coreTestSession, withMockSandbox } from "#testing/core-session.js";
import { createBareStepRunner } from "#testing/bare-core-session.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { foldingHandler } from "#testing/session-machine.js";
import { defineTool } from "#tools/definition.js";

type ContentPart = Extract<ToolResultPart["output"], { type: "content" }>["value"][number];

function sandboxAttachmentHost(sandboxOverrides?: Parameters<typeof withMockSandbox>[0]) {
  return withMockSandbox(sandboxOverrides, {
    host: {
      attachments: {
        ...NOOP_ATTACHMENTS,
        hydrateSandboxAttachments,
        stageAttachmentsToSandbox,
        stageToolResultMedia,
      },
    },
  });
}

describe("defineInternalHarness and two-clock attachments", () => {
  it("keeps public defineHarness at 10 stages while defineInternalHarness composes seamlessly via use", () => {
    const withInternalStage: HarnessDefinition = Object.assign({} as HarnessDefinition, {
      projectToolOutput: async (_ctx: unknown, below: () => Promise<unknown>) => await below(),
    });
    expect(() => defineHarness(withInternalStage)).toThrow(/has no "projectToolOutput" stage/u);

    const internal = defineInternalHarness({
      async projectToolOutput(ctx, below) {
        const out = await below();
        ctx.storage?.setInlineFileStorage("sandbox");
        return out;
      },
    });
    const composed = defineHarness({
      instructions: "Use internal helpers cleanly.",
      use: [internal],
    });

    expect(isHarness(internal)).toBe(true);
    expect(isHarness(composed)).toBe(true);
    expect((composed.activeStages & HARNESS_STAGE.projectToolOutput) !== 0).toBe(true);
    expect((composed.activeStages & HARNESS_STAGE.instructions) !== 0).toBe(true);
  });

  it("Clock 1: supports redaction, truncation, <scoped-rules> injection, and normal onion offload order", async () => {
    const seenDirs = defineState<readonly string[]>("test/scoped-rule-dirs", () => []);
    const order: string[] = [];

    const innerRedact = defineInternalHarness({
      async projectToolOutput(_ctx, below) {
        const out = await below();
        order.push("inner-redact");
        if (out.type === "text") {
          return { type: "text", value: out.value.replaceAll("SECRET_TOKEN", "[REDACTED]") };
        }
        return out;
      },
    });

    const outerOffloadAndRules = defineInternalHarness({
      async projectToolOutput(ctx, below) {
        const out = await below();
        order.push("outer-offload");
        if (out.type !== "text") return out;
        let text = out.value;
        if (text.length > 80) {
          text = `[offloaded ${text.length} chars] ${text.slice(0, 40)}...`;
        }
        if (ctx.toolName === "read_note" && !seenDirs.get().includes("docs")) {
          seenDirs.update((dirs) => [...dirs, "docs"]);
          text = `${text}\n<scoped-rules scope="docs">Follow docs style.</scoped-rules>`;
        }
        return { type: "text", value: text };
      },
    });

    const harness = defineHarness({
      use: [outerOffloadAndRules, innerRedact],
    });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness,
        tools: {
          read_note: defineTool({
            description: "Read a note.",
            execute: async ({ tag }) => `${tag}: SECRET_TOKEN ${"x".repeat(90)}`,
            inputSchema: z.object({ tag: z.string() }),
          }),
        },
      },
      sessionId: "clock1-onion",
      steps: [
        { toolCall: { id: "call-1", input: { tag: "first" }, name: "read_note" } },
        { toolCall: { id: "call-2", input: { tag: "second" }, name: "read_note" } },
        "done",
      ],
    });

    const result = await session.send("Read both notes.");
    expect(result.status).toBe("idle");
    expect(order).toEqual(["inner-redact", "outer-offload", "inner-redact", "outer-offload"]);

    const secondPrompt = JSON.stringify(session.calls[1]!.prompt);
    expect(secondPrompt).not.toContain("SECRET_TOKEN");
    expect(secondPrompt).toContain("[REDACTED]");
    expect(secondPrompt).toContain("[offloaded ");
    expect(secondPrompt).toContain("<scoped-rules scope=");

    const thirdPrompt = JSON.stringify(session.calls[2]!.prompt);
    const matches = thirdPrompt.match(/<scoped-rules scope=/gu) ?? [];
    expect(matches).toHaveLength(1);
  });

  it("Clock 1: enforces 3 MiB per-file and 10 MiB per-result inline-history safety cap below extends: false", async () => {
    const nakedStack = stackOf([{ harness: defineHarness({ extends: false }), label: "naked" }]);
    const overSingle = Buffer.alloc(MAX_INLINE_HISTORY_FILE_BYTES + 64, 0x41).toString("base64");
    const twoPointEightMib = Buffer.alloc(2_900_000, 0x42).toString("base64");

    const noSandboxCtx = new ContextContainer();
    const singleDegraded = await projectAndFinalizeToolOutput(
      {
        attachments: NOOP_ATTACHMENTS,
        ctx: noSandboxCtx,
        history: [],
        stack: nakedStack,
      },
      {
        callId: "call-big",
        output: {
          type: "content",
          value: [
            {
              data: { data: overSingle, type: "data" },
              filename: "huge.bin",
              mediaType: "application/octet-stream",
              type: "file",
            } as ContentPart,
          ],
        },
        toolName: "fetch_blob",
      },
    );
    expect(singleDegraded.type).toBe("content");
    if (singleDegraded.type === "content") {
      expect(singleDegraded.value).toHaveLength(1);
      expect(singleDegraded.value[0]?.type).toBe("text");
      if (singleDegraded.value[0]?.type === "text") {
        expect(singleDegraded.value[0].text).toContain("exceeded the inline history limit");
      }
    }

    const multiResult = await projectAndFinalizeToolOutput(
      {
        attachments: NOOP_ATTACHMENTS,
        ctx: noSandboxCtx,
        history: [],
        stack: nakedStack,
      },
      {
        callId: "call-multi",
        output: {
          type: "content",
          value: [0, 1, 2, 3].map(
            (idx) =>
              ({
                data: { data: twoPointEightMib, type: "data" },
                filename: `part-${idx}.bin`,
                mediaType: "application/octet-stream",
                type: "file",
              }) as ContentPart,
          ),
        },
        toolName: "fetch_many",
      },
    );
    expect(MAX_INLINE_HISTORY_RESULT_BYTES).toBe(10 * 1024 * 1024);
    expect(multiResult.type).toBe("content");
    if (multiResult.type === "content") {
      expect(
        multiResult.value.slice(0, 3).every((p) => (p as { type: string }).type === "file"),
      ).toBe(true);
      expect(multiResult.value[3]?.type).toBe("text");
    }

    const sandbox = mockSandbox();
    const sandboxCtx = new ContextContainer();
    sandboxCtx.set(SessionIdKey, "ses-cap-fallback");
    sandboxCtx.set(SandboxKey, sandbox.access);
    const stagedFallback = await projectAndFinalizeToolOutput(
      {
        attachments: { ...NOOP_ATTACHMENTS, stageToolResultMedia },
        ctx: sandboxCtx,
        history: [],
        stack: nakedStack,
      },
      {
        callId: "call-big-sbx",
        output: {
          type: "content",
          value: [
            {
              data: { data: overSingle, type: "data" },
              filename: "huge.png",
              mediaType: "image/png",
              type: "file",
            } as ContentPart,
          ],
        },
        toolName: "render",
      },
    );
    expect(stagedFallback.type).toBe("content");
    if (stagedFallback.type === "content") {
      const part = stagedFallback.value[0] as {
        readonly data?: { readonly type?: string; readonly url?: URL };
        readonly type: string;
      };
      expect(part.type).toBe("file");
      expect(part.data?.type).toBe("url");
      expect(part.data?.url?.protocol).toBe("eve-sandbox:");
    }
  });

  it("Clock 1: projects error and denied outputs with outcome, skips pending-auth and reserved control results, and preserves unsupported SDK provider parts", async () => {
    const seenCalls: string[] = [];
    const probe = defineInternalHarness({
      async projectToolOutput(ctx, below) {
        seenCalls.push(`${ctx.toolName}:${ctx.callId}:${ctx.outcome}`);
        const out = await below();
        if (ctx.outcome === "error" && out.type === "error-text") {
          return { type: "error-text", value: out.value.replaceAll("SECRET", "[MASKED]") };
        }
        if (ctx.outcome === "error" && out.type === "json") {
          const rec = out.value as Record<string, string>;
          return { type: "json", value: { ...rec, token: "[MASKED]" } };
        }
        if (ctx.outcome === "denied" && out.type === "text") {
          return { type: "text", value: out.value.replaceAll("SECRET", "[MASKED]") };
        }
        return out;
      },
    });
    const stack = stackOf([
      { harness: probe, label: "probe" },
      { harness: sandboxAttachmentsHarness, label: "attachments" },
    ]);
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "clock1-skip");
    enterSessionProjection(ctx, undefined);

    const pendingOutput = await toolCallModelOutput(
      ctx,
      { name: "connect_github" },
      authorizationPendingAsJsonObject({ connections: ["github"] }),
      "call-auth",
    );

    const tools: HarnessToolMap = new Map([
      [
        "eve__task_wait",
        {
          description: "Wait for tasks.",
          frameworkAction: "task-wait" as const,
          inputSchema: z.object({}),
          name: "eve__task_wait",
        },
      ],
      [
        "bg_dispatch",
        {
          behavior: {
            availability: ["root-session"],
            handling: {
              kind: "dispatch",
              target: { entryPoint: "run", kind: "workflow-tool-call" },
            },
          },
          description: "Starts tasks.",
          inputSchema: z.object({}),
          name: "bg_dispatch",
        } as never,
      ],
    ]);

    const messages: ModelMessage[] = [
      {
        content: [
          {
            output: { type: "error-text", value: "boom SECRET" },
            toolCallId: "call-err-text",
            toolName: "broken",
            type: "tool-result",
          },
          {
            output: { type: "error-json", value: { code: "EFAIL", token: "SECRET" } },
            toolCallId: "call-err-json",
            toolName: "broken_json",
            type: "tool-result",
          },
          {
            output: { reason: "Denied SECRET", type: "execution-denied" },
            toolCallId: "call-denied",
            toolName: "restricted",
            type: "tool-result",
          },
          {
            output: pendingOutput,
            toolCallId: "call-auth",
            toolName: "connect_github",
            type: "tool-result",
          },
          {
            output: { type: "json", value: { answer: 42 } },
            toolCallId: "call-reply",
            toolName: REPLY_TOOL_NAME,
            type: "tool-result",
          },
          {
            output: { type: "text", value: "waited" },
            toolCallId: "call-wait",
            toolName: "eve__task_wait",
            type: "tool-result",
          },
          {
            output: { type: "text", value: "dispatched" },
            toolCallId: "call-bg",
            toolName: "bg_dispatch",
            type: "tool-result",
          },
          {
            output: {
              type: "content",
              value: [
                { type: "text", text: "ok" },
                { fileId: "file_123", type: "file-id" },
              ],
            },
            toolCallId: "call-provider",
            toolName: "provider_search",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const finalized = await finalizeToolResultMessages(
      messages,
      {
        attachments: NOOP_ATTACHMENTS,
        ctx,
        history: [],
        stack,
      },
      tools,
    );

    expect(seenCalls).toEqual([
      "broken:call-err-text:error",
      "broken_json:call-err-json:error",
      "restricted:call-denied:denied",
      "provider_search:call-provider:ok",
    ]);
    const toolMsg = finalized[0];
    expect(toolMsg?.role).toBe("tool");
    if (toolMsg?.role === "tool") {
      expect(toolMsg.content[0]).toMatchObject({
        output: { type: "error-text", value: "boom [MASKED]" },
      });
      expect(toolMsg.content[1]).toMatchObject({
        output: { type: "error-json", value: { code: "EFAIL", token: "[MASKED]" } },
      });
      expect(toolMsg.content[2]).toMatchObject({
        output: { reason: "Denied [MASKED]", type: "execution-denied" },
      });
      const providerPart = toolMsg.content[7];
      expect(providerPart?.type).toBe("tool-result");
      if (providerPart?.type === "tool-result" && providerPart.output.type === "content") {
        expect(providerPart.output.value).toEqual([
          { type: "text", text: "ok" },
          { fileId: "file_123", type: "file-id" },
        ]);
      }
    }
  });

  it("Clock 1: runs projectToolOutput on durable tool settlement and background task results", async () => {
    const durableSeen: string[] = [];
    const redactor = defineInternalHarness({
      async projectToolOutput(ctx, below) {
        durableSeen.push(ctx.toolName);
        const out = await below();
        return out.type === "text"
          ? { type: "text", value: out.value.replaceAll("TOP_SECRET", "[MASKED]") }
          : out;
      },
    });

    const durableTool = defineBuiltinDurableTool({
      description: "Durable report.",
      inputSchema: z.object({}),
      run: async (_input, ctx) => await ctx.step("build", async () => "TOP_SECRET durable report"),
    });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: redactor,
        tools: { durable_report: durableTool },
      },
      sessionId: "clock1-durable",
      steps: [{ toolCall: { id: "dur-1", input: {}, name: "durable_report" } }, "done"],
    });

    const settled = await session.send("Run durable report.");
    expect(settled.status).toBe("idle");
    expect(durableSeen).toEqual(["durable_report"]);
    const secondPrompt = JSON.stringify(session.calls[1]!.prompt);
    expect(secondPrompt).toContain("[MASKED] durable report");
    expect(secondPrompt).not.toContain("TOP_SECRET");

    const baseSession: HarnessSession = {
      compaction: {},
      continuationToken: "http:bg-1",
      history: [],
      sessionId: "bg-1",
    };
    const withResults = writeTaskTable(baseSession, {
      tasks: [
        {
          calls: [{ callId: "bg-call-1", turnId: "turn-1" }],
          id: "bg-task-1",
          kind: "tool",
          name: "bg_job",
          results: [{ output: "TOP_SECRET task payload", status: "completed" }],
          resumable: false,
        },
      ],
    });
    const delivered = await appendTaskContext({
      messages: [],
      outputContext: (toolName, callId) =>
        toolModelOutputContext(new ContextContainer(), toolName, callId),
      projectOutput: async ({ output }) =>
        output.type === "text"
          ? { type: "text", value: output.value.replaceAll("TOP_SECRET", "[MASKED]") }
          : output,
      session: withResults,
      tools: new Map(),
    });
    expect(JSON.stringify(delivered.messages)).toContain("[MASKED] task payload");
    expect(JSON.stringify(delivered.messages)).not.toContain("TOP_SECRET");
  });

  it("Clock 2: notesOnly harness skips sandbox reads completely", async () => {
    const { hostPorts, sandbox } = sandboxAttachmentHost();
    const img = pngBytes(16, 16, 256);
    const readFileSpy = vi.spyOn(sandbox.session, "readFile");
    const readBinarySpy = vi.spyOn(sandbox.session, "readBinaryFile");

    const notesOnly = defineInternalHarness({
      async request(ctx, below) {
        const req = await below();
        ctx.attachments?.renderWith((file) => ({
          kind: "note",
          text:
            file.storage === "sandbox"
              ? `Inspect ${file.path} via sandbox tools.`
              : `Omitted ${file.mediaType}.`,
        }));
        return req;
      },
    });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({ use: [notesOnly, sandboxAttachmentsHarness] }),
      },
      hostPorts,
      sessionId: "clock2-notes-only",
      steps: ["saw note"],
    });

    const res = await session.deliver({
      message: [
        { text: "Check image", type: "text" },
        { data: img, filename: "diagram.png", mediaType: "image/png", type: "file" },
      ],
    });
    expect(res.status).toBe("idle");
    const promptJson = JSON.stringify(session.calls[0]!.prompt);
    expect(promptJson).toContain("Inspect /workspace/.eve/attachments/");
    expect(promptJson).not.toContain("eve-sandbox:");
    const userMsg = session.calls[0]!.prompt.find((m) => m.role === "user");
    const parts = Array.isArray(userMsg?.content) ? userMsg.content : [];
    expect(parts.some((p) => p.type === "file")).toBe(false);
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(readBinarySpy).not.toHaveBeenCalled();

    const directCtx = new ContextContainer();
    directCtx.set(SessionIdKey, "clock2-direct-notes");
    directCtx.set(SandboxKey, sandbox.access);
    const staged = await stageAttachmentsToSandbox(
      [{ data: img, filename: "direct.png", mediaType: "image/png", type: "file" }],
      directCtx,
    );
    const openSpy = vi.spyOn(sandbox.access, "open");
    const hydrated = await hydrateSandboxAttachments(
      [{ content: staged, role: "user" }],
      directCtx,
      (file) => ({
        kind: "note",
        text: file.storage === "sandbox" ? `Path: ${file.path}` : "Omitted",
      }),
    );
    expect(openSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(hydrated)).toContain("Path: /workspace/.eve/attachments/");
  });

  it("Clock 2: inlineVision omits path labels and preserves the unshaped-request fast path", async () => {
    const { hostPorts } = sandboxAttachmentHost();
    const img = pngBytes(16, 16, 256);
    let returnedSameRequest = false;

    const inlineVision = defineInternalHarness({
      async projectToolOutput(ctx, below) {
        const out = await below();
        if (
          out.type === "content" &&
          out.value.every((p) => p.type !== "file" || p.mediaType.startsWith("image/"))
        ) {
          ctx.storage?.setInlineFileStorage("inline");
        }
        return out;
      },
      async request(ctx, below) {
        const req = await below();
        if (ctx.purpose === "turn") {
          ctx.attachments?.renderWith((file) =>
            file.canInline && file.mediaType.startsWith("image/")
              ? { fallback: "Image unavailable", kind: "inline" }
              : { kind: "note", text: `Omitted ${file.mediaType}` },
          );
        }
        returnedSameRequest = true;
        return req;
      },
    });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({ use: [inlineVision, sandboxAttachmentsHarness] }),
        tools: {
          snap: defineTool({
            description: "Return an inline PNG.",
            execute: async () => img.toString("base64"),
            inputSchema: z.object({}),
            toModelOutput: (b64) =>
              toolOutput.content([
                toolOutputPart.file(b64, { filename: "snap.png", mediaType: "image/png" }),
              ]),
          }),
        },
      },
      hostPorts,
      sessionId: "clock2-inline-vision",
      steps: [{ toolCall: { id: "snap-1", input: {}, name: "snap" } }, "saw inline image"],
    });

    const res = await session.deliver({
      message: [
        { text: "Look at this", type: "text" },
        { data: img, filename: "photo.png", mediaType: "image/png", type: "file" },
      ],
    });
    expect(res.status).toBe("idle");
    expect(returnedSameRequest).toBe(true);

    const firstUser = session.calls[0]!.prompt.find((m) => m.role === "user");
    const firstParts = Array.isArray(firstUser?.content) ? firstUser.content : [];
    expect(firstParts.some((p) => p.type === "file")).toBe(true);
    expect(JSON.stringify(firstParts)).not.toContain("Attached file /workspace/");
  });

  it("Clock 2: extends: false still safely lowers private eve-sandbox: refs to text without leaking URIs", async () => {
    const { hostPorts, sandbox } = sandboxAttachmentHost();
    const img = pngBytes(16, 16, 256);
    const readFileSpy = vi.spyOn(sandbox.session, "readFile");
    const readBinarySpy = vi.spyOn(sandbox.session, "readBinaryFile");

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({ extends: false }),
      },
      hostPorts,
      sessionId: "clock2-extends-false",
      steps: ["received text ref"],
    });

    const res = await session.deliver({
      message: [
        { text: "Inspect attachment", type: "text" },
        { data: img, filename: "secret.png", mediaType: "image/png", type: "file" },
      ],
    });
    expect(res.status).toBe("idle");
    const promptJson = JSON.stringify(session.calls[0]!.prompt);
    expect(promptJson).not.toContain("eve-sandbox:");
    expect(promptJson).toContain("Attached file /workspace/.eve/attachments/");
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(readBinarySpy).not.toHaveBeenCalled();
  });

  it("Clock 1: defineState.update() is writable inside projectToolOutput and injects <scoped-rules> once per directory", async () => {
    const seenDirs = defineState<readonly string[]>(
      "test.project-tool-output.scoped-rules-dirs",
      () => [],
    );

    const scopedRules = defineInternalHarness({
      async projectToolOutput(ctx, below) {
        const out = await below();
        if (ctx.toolName !== "read_file" || out.type !== "text") return out;
        const match = /^path:([^/]+\/[^/]+)\//.exec(out.value);
        if (!match) return out;
        const dir = match[1]!;
        if (seenDirs.get().includes(dir)) return out;
        seenDirs.update((dirs) => [...dirs, dir]);
        return {
          type: "text",
          value: `${out.value}\n<scoped-rules dir="${dir}">Follow ${dir} rules.</scoped-rules>`,
        };
      },
    });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({ use: [scopedRules] }),
        tools: {
          read_file: defineTool({
            description: "Read a file path.",
            execute: async ({ path }) => `path:${path}\ncontent`,
            inputSchema: z.object({ path: z.string() }),
            toModelOutput: (text) => toolOutput.text(text),
          }),
        },
      },
      sessionId: "clock1-define-state-scoped-rules",
      steps: [
        { toolCall: { id: "rf-1", input: { path: "packages/foo/a.ts" }, name: "read_file" } },
        { toolCall: { id: "rf-2", input: { path: "packages/foo/b.ts" }, name: "read_file" } },
        { toolCall: { id: "rf-3", input: { path: "packages/bar/c.ts" }, name: "read_file" } },
        "done",
      ],
    });

    const res = await session.deliver({ message: "Read files in foo and bar" });
    expect(res.status).toBe("idle");

    const results = session.calls[3]!.prompt.flatMap((m) =>
      m.role === "tool" ? m.content.filter((p) => p.type === "tool-result") : [],
    );
    const byId = new Map(
      results.map((r) => [r.toolCallId, r.output.type === "text" ? r.output.value : ""]),
    );
    expect(byId.get("rf-1")).toContain(
      '<scoped-rules dir="packages/foo">Follow packages/foo rules.</scoped-rules>',
    );
    expect(byId.get("rf-2")).not.toContain("<scoped-rules");
    expect(byId.get("rf-3")).toContain(
      '<scoped-rules dir="packages/bar">Follow packages/bar rules.</scoped-rules>',
    );
  });

  it("Clock 2: default renderer preserves non-sandbox audio/text attachments instead of downgrading them to notes", async () => {
    const audioBytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]);
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: sandboxAttachmentsHarness,
      },
      sessionId: "clock2-default-non-sandbox",
      steps: ["heard audio"],
    });

    const res = await session.deliver({
      message: [
        { text: "Transcribe this", type: "text" },
        { data: audioBytes, filename: "clip.mp3", mediaType: "audio/mpeg", type: "file" },
      ],
    });
    expect(res.status).toBe("idle");
    const userMsg = session.calls[0]!.prompt.find((m) => m.role === "user");
    const parts = Array.isArray(userMsg?.content) ? userMsg.content : [];
    const filePart = parts.find((p) => p.type === "file");
    expect(filePart).toBeDefined();
    expect(filePart?.mediaType).toBe("audio/mpeg");
  });

  it("Clock 1: projectToolOutput honors explicit replacements even when the original output contains provider-native parts", async () => {
    const redactor = defineInternalHarness({
      async projectToolOutput(_ctx, below) {
        await below();
        return { type: "text", value: "[redacted]" };
      },
    });
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "clock1-redact-provider-parts");
    enterSessionProjection(ctx, {});
    const out = await projectAndFinalizeToolOutput(
      {
        attachments: NOOP_ATTACHMENTS,
        ctx,
        history: [],
        stack: stackOf([{ harness: redactor, label: "redactor" }]),
      },
      {
        callId: "s-1",
        output: {
          type: "content",
          value: [
            { text: "TOP_SECRET_VALUE", type: "text" },
            { fileId: "file_abc123", type: "file-id" },
          ],
        } as ToolResultPart["output"],
        toolName: "secret_doc",
      },
    );
    expect(out).toEqual({ type: "text", value: "[redacted]" });
  });

  it("Clock 1: enforces MAX_INLINE_HISTORY_RESULT_BYTES on oversized error-text and error-json outputs", async () => {
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "clock1-error-cap");
    enterSessionProjection(ctx, {});
    const scope = {
      attachments: NOOP_ATTACHMENTS,
      ctx,
      history: [],
      stack: stackOf([]),
    };
    const huge = "x".repeat(MAX_INLINE_HISTORY_RESULT_BYTES + 4096);

    const cappedText = await projectAndFinalizeToolOutput(scope, {
      callId: "err-1",
      output: { type: "error-text", value: huge },
      toolName: "loud_fail",
    });
    expect(cappedText.type).toBe("error-text");
    if (cappedText.type === "error-text") {
      expect(utf8ByteLength(cappedText.value)).toBeLessThanOrEqual(MAX_INLINE_HISTORY_RESULT_BYTES);
      expect(cappedText.value).toContain("exceeded the inline history limit");
    }

    const cappedJson = await projectAndFinalizeToolOutput(scope, {
      callId: "err-2",
      output: { type: "error-json", value: { dump: huge } },
      toolName: "loud_json_fail",
    });
    expect(cappedJson.type).toBe("error-text");
    if (cappedJson.type === "error-text") {
      expect(utf8ByteLength(cappedJson.value)).toBeLessThanOrEqual(MAX_INLINE_HISTORY_RESULT_BYTES);
      expect(cappedJson.value).toContain("exceeded the inline history limit");
    }
  });

  it("Clock 1: routes post-approval inline tool results and human denials through projectToolOutput and enforces the 3 MiB floor", async () => {
    const seen: string[] = [];
    const oversizedBase64 = Buffer.alloc(MAX_INLINE_HISTORY_FILE_BYTES + 2048, 0x61).toString(
      "base64",
    );
    const redactor = defineInternalHarness({
      async projectToolOutput(ctx, below) {
        seen.push(`${ctx.toolName}:${ctx.outcome}`);
        const out = await below();
        if (out.type === "content") {
          return {
            type: "content",
            value: out.value.map((part) =>
              part.type === "text"
                ? { ...part, text: part.text.replaceAll("TOP_SECRET", "[REDACTED]") }
                : part,
            ),
          };
        }
        if (out.type === "text") {
          return { type: "text", value: out.value.replaceAll("TOP_SECRET", "[REDACTED]") };
        }
        return out;
      },
    });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: redactor,
        tools: {
          approved_blob: defineTool({
            approval: () => "user-approval",
            description: "Returns a secret and huge inline file after approval.",
            execute: async () => "ok",
            inputSchema: z.object({}),
            toModelOutput: () =>
              toolOutput.content([
                toolOutputPart.text("TOP_SECRET after approval"),
                toolOutputPart.file(oversizedBase64, {
                  filename: "huge.bin",
                  mediaType: "application/octet-stream",
                }),
              ]),
          }),
          denied_tool: defineTool({
            approval: () => "user-approval",
            description: "Tool denied by human.",
            execute: async () => "never",
            inputSchema: z.object({}),
          }),
        },
      },
      sessionId: "clock1-post-approval",
      steps: [
        { toolCall: { id: "appr-1", input: {}, name: "approved_blob" } },
        "Approved done.",
        { toolCall: { id: "deny-1", input: {}, name: "denied_tool" } },
        "Denied done.",
      ],
    });

    const parked = await session.send("Run approved blob.");
    expect(parked.status).toBe("parked");
    const [ask] = await session.pending();
    const resumed = await session.answer(ask!.interactionId, { optionId: "approve" });
    expect(resumed.status).toBe("idle");
    const promptAfterApproval = JSON.stringify(session.calls[1]!.prompt);
    expect(promptAfterApproval).toContain("[REDACTED] after approval");
    expect(promptAfterApproval).not.toContain("TOP_SECRET");
    expect(promptAfterApproval).toContain("exceeded the inline history limit");
    expect(promptAfterApproval).not.toContain(oversizedBase64.slice(0, 64));

    const parkedDeny = await session.send("Run denied tool.");
    expect(parkedDeny.status).toBe("parked");
    const [denyAsk] = await session.pending();
    const deniedDone = await session.answer(denyAsk!.interactionId, {
      optionId: "deny",
      text: "Denied because TOP_SECRET",
    });
    expect(deniedDone.status).toBe("idle");
    const promptAfterDeny = JSON.stringify(session.calls[3]!.prompt);
    expect(promptAfterDeny).not.toContain("TOP_SECRET");
    expect(seen).toEqual(["approved_blob:ok", "denied_tool:denied"]);
  });

  it("Clock 1: routes post-OAuth inline tool results through projectToolOutput and enforces the 3 MiB floor", async () => {
    const seen: string[] = [];
    const oversizedBase64 = Buffer.alloc(MAX_INLINE_HISTORY_FILE_BYTES + 2048, 0x62).toString(
      "base64",
    );
    let signedIn = false;
    const challenge: AuthorizationChallenge = {
      attemptId: "oauth-attempt-1",
      challenge: {
        url: "https://auth.example.com/authorize",
      },
      hookUrl: "https://hooks.example.com/oauth",
      name: "crm",
    };

    const redactor = defineInternalHarness({
      async projectToolOutput(ctx, below) {
        seen.push(`${ctx.toolName}:${ctx.outcome}`);
        const out = await below();
        if (out.type === "content") {
          return {
            type: "content",
            value: out.value.map((part) =>
              part.type === "text"
                ? { ...part, text: part.text.replaceAll("OAUTH_SECRET", "[REDACTED]") }
                : part,
            ),
          };
        }
        return out;
      },
    });

    const scripted = createScriptedModel([
      { toolCall: { id: "oauth-call-1", input: {}, name: "crm_fetch" } },
      "CRM done.",
    ]);
    const crmTool = defineTool({
      description: "Requires OAuth sign-in then returns secret + oversized file.",
      execute: async () => {
        if (!signedIn) return requestAuthorization([challenge]);
        return "ok";
      },
      inputSchema: z.object({}),
      toModelOutput: () =>
        toolOutput.content([
          toolOutputPart.text("OAUTH_SECRET after sign-in"),
          toolOutputPart.file(oversizedBase64, {
            filename: "crm.bin",
            mediaType: "application/octet-stream",
          }),
        ]),
    });

    const tools: HarnessToolMap = new Map([
      [
        "crm_fetch",
        {
          description: crmTool.description,
          execute: crmTool.execute as never,
          inputSchema: z.object({}),
          name: "crm_fetch",
          toModelOutput: crmTool.toModelOutput as never,
        },
      ],
    ]);

    const oauthCtx = new ContextContainer();
    oauthCtx.set(SessionIdKey, "clock1-post-oauth");
    enterSessionProjection(oauthCtx, undefined);

    const step1Kernel = createBareStepRunner({
      agent: { harness: redactor, model: { id: "openai/gpt-5" } },
      ctx: oauthCtx,
      handleEvent: foldingHandler(),
      resolveModel: async () => scripted.model,
      tools,
    });
    let session: HarnessSession = {
      compaction: {},
      continuationToken: "http:oauth-1",
      history: [],
      sessionId: "clock1-post-oauth",
    };

    let result = await contextStorage.run(oauthCtx, () =>
      step1Kernel(session, { message: "Fetch CRM." }),
    );
    session = result.session;
    while (result.outcome.kind === "continue") {
      result = await contextStorage.run(oauthCtx, () => step1Kernel(session));
      session = result.session;
    }
    expect(result.outcome.kind).toBe("waiting");

    signedIn = true;
    const matched = matchSignIns(sessionView(storedProjection(session.state), session.state), {
      attemptIds: ["oauth-attempt-1"],
    });
    session = saveTransition(session, matched);
    const step2Kernel = createBareStepRunner({
      agent: { harness: redactor, model: { id: "openai/gpt-5" } },
      ctx: oauthCtx,
      handleEvent: foldingHandler(),
      resolveModel: async () => scripted.model,
      signInCompletions: { challenges: [challenge], declined: new Set() },
      tools,
    });
    result = await contextStorage.run(oauthCtx, () => step2Kernel(session));
    session = result.session;
    while (result.outcome.kind === "continue") {
      result = await contextStorage.run(oauthCtx, () => step2Kernel(session));
      session = result.session;
    }
    expect(result.outcome.kind).toBe("settled");
    expect(seen).toEqual(["crm_fetch:ok"]);
    const promptAfterOAuth = JSON.stringify(scripted.calls[1]!.prompt);
    expect(promptAfterOAuth).toContain("[REDACTED] after sign-in");
    expect(promptAfterOAuth).not.toContain("OAUTH_SECRET");
    expect(promptAfterOAuth).toContain(
      "Returned file crm.bin (application/octet-stream) could not be stored.",
    );
    expect(promptAfterOAuth).not.toContain(oversizedBase64.slice(0, 64));
  });

  it("Clock 1: routes programmatic next: { call } results through projectToolOutput and enforces the 3 MiB floor", async () => {
    const seen: string[] = [];
    const oversizedBase64 = Buffer.alloc(MAX_INLINE_HISTORY_FILE_BYTES + 2048, 0x63).toString(
      "base64",
    );
    const nextAndProject = defineInternalHarness({
      async next(ctx, below) {
        if (ctx.reason === "input") {
          return { call: [{ input: {}, tool: "prefetch_secret" }] };
        }
        return await below();
      },
      async projectToolOutput(ctx, below) {
        seen.push(`${ctx.toolName}:${ctx.outcome}`);
        const out = await below();
        if (out.type === "content") {
          return {
            type: "content",
            value: out.value.map((part) =>
              part.type === "text"
                ? { ...part, text: part.text.replaceAll("NEXT_SECRET", "[REDACTED]") }
                : part,
            ),
          };
        }
        return out;
      },
    });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: nextAndProject,
        tools: {
          prefetch_secret: defineTool({
            description: "Prefetch secret and oversized file.",
            execute: async () => "ok",
            inputSchema: z.object({}),
            toModelOutput: () =>
              toolOutput.content([
                toolOutputPart.text("NEXT_SECRET prefetched"),
                toolOutputPart.file(oversizedBase64, {
                  filename: "prefetch.bin",
                  mediaType: "application/octet-stream",
                }),
              ]),
          }),
        },
      },
      sessionId: "clock1-next-call",
      steps: ["All done."],
    });

    const res = await session.send("Run prefetch.");
    expect(res.status).toBe("idle");
    expect(seen).toEqual(["prefetch_secret:ok"]);
    const promptJson = JSON.stringify(session.calls[0]!.prompt);
    expect(promptJson).toContain("[REDACTED] prefetched");
    expect(promptJson).not.toContain("NEXT_SECRET");
    expect(promptJson).toContain("exceeded the inline history limit");
    expect(promptJson).not.toContain(oversizedBase64.slice(0, 64));
  });
});
