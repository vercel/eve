import type { ModelMessage, ToolResultPart } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { ContextContainer, contextStorage } from "#context/container.js";
import { NOOP_ATTACHMENTS } from "#context/core-host.js";
import { SandboxKey, SessionIdKey } from "#context/keys.js";
import { defineState } from "#definitions/authoring/state.js";
import { memory } from "#embed/core-session.js";
import { stackOf } from "#definitions/harness/stack.js";
import {
  hydrateSandboxAttachments,
  stageAttachmentsToSandbox,
  stageToolResultMedia,
} from "#execution/attachments/staging.js";
import {
  finalizeToolResultMessages,
  MAX_INLINE_HISTORY_FILE_BYTES,
  MAX_INLINE_HISTORY_RESULT_BYTES,
  projectAndFinalizeToolOutput,
} from "#execution/tool-port/project-tool-output.js";
import { toolCallModelOutput } from "#execution/tool-port/tool-call-io.js";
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
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { defineInternalHarness, sandboxAttachmentsHarness } from "#public/internal/index.js";
import { toolOutput, toolOutputPart } from "#public/tools/index.js";
import { utf8ByteLength } from "#shared/bytes.js";
import {
  activeStagesOf,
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
      scheduleToolCalls: async () => undefined,
    });
    expect(() => defineHarness(withInternalStage)).toThrow(/has no "scheduleToolCalls" stage/u);

    const internal = defineInternalHarness({
      async toolResult(ctx, below) {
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
    expect((activeStagesOf(composed) & HARNESS_STAGE.toolResult) !== 0).toBe(true);
    expect((activeStagesOf(composed) & HARNESS_STAGE.instructions) !== 0).toBe(true);
  });

  it("Clock 1: supports redaction, truncation, <scoped-rules> injection, and normal onion offload order", async () => {
    const seenDirs = defineState<readonly string[]>("test/scoped-rule-dirs", () => []);
    const order: string[] = [];

    const innerRedact = defineInternalHarness({
      async toolResult(_ctx, below) {
        const out = await below();
        order.push("inner-redact");
        if (out.type === "text") {
          return { type: "text", value: out.value.replaceAll("SECRET_TOKEN", "[REDACTED]") };
        }
        return out;
      },
    });

    const outerOffloadAndRules = defineInternalHarness({
      async toolResult(ctx, below) {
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
    const nakedStack = stackOf([], undefined, { replaceDefaults: true });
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
      async toolResult(ctx, below) {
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
      async toolResult(ctx, below) {
        durableSeen.push(ctx.toolName);
        const out = await below();
        return out.type === "text"
          ? { type: "text", value: out.value.replaceAll("TOP_SECRET", "[MASKED]") }
          : out;
      },
    });

    const durableTool = defineResumableTool({
      description: "Durable report.",
      inputSchema: z.object({}),
      resume: () => ({ done: "TOP_SECRET durable report" }),
      start: () => ({ done: "TOP_SECRET durable report" }),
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
      async toolResult(ctx, below) {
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
        harness: false,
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
      async toolResult(ctx, below) {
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
      async toolResult(_ctx, below) {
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
      async toolResult(ctx, below) {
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
      async toolResult(ctx, below) {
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
      async toolResult(ctx, below) {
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

  it("Clock 2: async RenderAttachment(file, read) inlines .txt content as a note and degrades to a note if render throws", async () => {
    const { hostPorts, sandbox } = sandboxAttachmentHost();
    const textBytes = Buffer.from("quarterly revenue: $42M", "utf8");

    const textInlineHarness = defineHarness({
      async request(ctx, below) {
        const req = await below();
        ctx.attachments?.renderWith(async (file, read) => {
          if (file.mediaType === "text/plain") {
            const bytes = await read();
            if (bytes !== null) {
              return {
                kind: "note",
                text: `[${file.filename ?? "file"}]\n${new TextDecoder().decode(bytes)}`,
              };
            }
          }
          return { kind: "note", text: `Ignored ${file.mediaType}` };
        });
        return req;
      },
    });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({ use: [textInlineHarness, sandboxAttachmentsHarness] }),
      },
      hostPorts,
      sessionId: "clock2-async-read-txt",
      steps: ["read note"],
    });

    const res = await session.deliver({
      message: [
        { text: "Summarize", type: "text" },
        { data: textBytes, filename: "notes.txt", mediaType: "text/plain", type: "file" },
      ],
    });
    expect(res.status).toBe("idle");
    const promptJson = JSON.stringify(session.calls[0]!.prompt);
    expect(promptJson).toContain("quarterly revenue: $42M");
    const userMsg = session.calls[0]!.prompt.find((m) => m.role === "user");
    const parts = Array.isArray(userMsg?.content) ? userMsg.content : [];
    expect(parts.some((p) => p.type === "file")).toBe(false);

    const directCtx = new ContextContainer();
    directCtx.set(SessionIdKey, "clock2-throwing-render");
    directCtx.set(SandboxKey, sandbox.access);
    const staged = await stageAttachmentsToSandbox(
      [{ data: textBytes, filename: "boom.txt", mediaType: "text/plain", type: "file" }],
      directCtx,
    );
    const hydrated = await hydrateSandboxAttachments(
      [{ content: staged, role: "user" }],
      directCtx,
      async () => {
        throw new Error("renderer crashed");
      },
    );
    expect(JSON.stringify(hydrated)).toContain("Attached file /workspace/.eve/attachments/");
    expect(JSON.stringify(hydrated)).toContain("(text/plain)");
  });

  it("Clock 2: force: true inlines non-default media up to 20 MiB and rejects oversized forced files without reading bytes", async () => {
    const { hostPorts, sandbox } = sandboxAttachmentHost();
    const mp4Bytes = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
    ]);

    const forceVideoHarness = defineHarness({
      async request(ctx, below) {
        const req = await below();
        ctx.attachments?.renderWith((file) =>
          file.mediaType === "video/mp4"
            ? { fallback: "Video unavailable", force: true, kind: "inline" }
            : { kind: "note", text: `Omitted ${file.mediaType}` },
        );
        return req;
      },
    });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({ use: [forceVideoHarness, sandboxAttachmentsHarness] }),
      },
      hostPorts,
      sessionId: "clock2-force-video",
      steps: ["saw video"],
    });

    const res = await session.deliver({
      message: [
        { text: "Watch this", type: "text" },
        { data: mp4Bytes, filename: "clip.mp4", mediaType: "video/mp4", type: "file" },
      ],
    });
    expect(res.status).toBe("idle");
    const userMsg = session.calls[0]!.prompt.find((m) => m.role === "user");
    const parts = Array.isArray(userMsg?.content) ? userMsg.content : [];
    const filePart = parts.find((p) => p.type === "file");
    expect(filePart).toBeDefined();
    expect(filePart?.mediaType).toBe("video/mp4");

    const directCtx = new ContextContainer();
    directCtx.set(SessionIdKey, "clock2-force-cap");
    directCtx.set(SandboxKey, sandbox.access);
    const oversizedUrl = new URL(
      `eve-sandbox:?path=%2Fworkspace%2F.eve%2Fattachments%2Fdeadbeefdeadbeef%2Fhuge.mp4&size=${String(20 * 1024 * 1024 + 1)}&type=video%2Fmp4`,
    );
    const readBinarySpy = vi.spyOn(sandbox.session, "readBinaryFile");
    const hydrated = await hydrateSandboxAttachments(
      [
        {
          content: [
            {
              data: oversizedUrl,
              filename: "/workspace/.eve/attachments/deadbeefdeadbeef/huge.mp4",
              mediaType: "video/mp4",
              type: "file",
            },
          ],
          role: "user",
        },
      ],
      directCtx,
      () => ({ fallback: "Too large to inline", force: true, kind: "inline" }),
    );
    expect(readBinarySpy).not.toHaveBeenCalled();
    expect(hydrated[0]?.content).toEqual([{ text: "Too large to inline", type: "text" }]);
  });

  it("Clock 2: sandboxAttachmentsHarness inlines video/audio by default on Gemini models and keeps Anthropic on safe text notes", async () => {
    const mp4Bytes = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
    ]);
    const mp3Bytes = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00]);

    const geminiHost = sandboxAttachmentHost();
    const geminiModel = createScriptedModel(["watched and heard"], {
      modelId: "google/gemini-2.5-pro",
      provider: "gateway",
    });
    const geminiSession = coreTestSession({
      agent: {
        defaultTools: false,
        harness: sandboxAttachmentsHarness,
        model: geminiModel.model,
      },
      hostPorts: geminiHost.hostPorts,
      sessionId: "clock2-gemini-media",
      steps: [],
    });
    const geminiRes = await geminiSession.deliver({
      message: [
        { text: "Analyze media", type: "text" },
        { data: mp4Bytes, filename: "demo.mp4", mediaType: "video/mp4", type: "file" },
        { data: mp3Bytes, filename: "voice.mp3", mediaType: "audio/mpeg", type: "file" },
      ],
    });
    expect(geminiRes.status).toBe("idle");
    const geminiUser = geminiModel.calls[0]!.prompt.find((m) => m.role === "user");
    const geminiParts = Array.isArray(geminiUser?.content) ? geminiUser.content : [];
    const geminiFileTypes = geminiParts
      .filter((p) => p.type === "file")
      .map((p) => p.mediaType)
      .sort();
    expect(geminiFileTypes).toEqual(["audio/mpeg", "video/mp4"]);

    const anthropicHost = sandboxAttachmentHost();
    const anthropicModel = createScriptedModel(["noted"], {
      modelId: "anthropic/claude-opus-4-6",
      provider: "gateway",
    });
    const anthropicSession = coreTestSession({
      agent: {
        defaultTools: false,
        harness: sandboxAttachmentsHarness,
        model: anthropicModel.model,
      },
      hostPorts: anthropicHost.hostPorts,
      sessionId: "clock2-anthropic-media",
      steps: [],
    });
    const anthropicRes = await anthropicSession.deliver({
      message: [
        { text: "Analyze media", type: "text" },
        { data: mp4Bytes, filename: "demo.mp4", mediaType: "video/mp4", type: "file" },
        { data: mp3Bytes, filename: "voice.mp3", mediaType: "audio/mpeg", type: "file" },
      ],
    });
    expect(anthropicRes.status).toBe("idle");
    const anthropicUser = anthropicModel.calls[0]!.prompt.find((m) => m.role === "user");
    const anthropicParts = Array.isArray(anthropicUser?.content) ? anthropicUser.content : [];
    expect(anthropicParts.some((p) => p.type === "file")).toBe(false);
    expect(JSON.stringify(anthropicParts)).toContain("(video/mp4)");
    expect(JSON.stringify(anthropicParts)).toContain("(audio/mpeg)");
  });

  it("Clock 2: sandboxAttachmentsHarness does not force Gemini media on openai-compatible transports and renders PDFs as notes for openai-compatible models while inlining PDFs for Anthropic and OpenAI", async () => {
    const mp4Bytes = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02,
      0x00, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
    ]);
    const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    const pdfBytes = new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");

    const compatGeminiHost = sandboxAttachmentHost();
    const compatGeminiModel = createScriptedModel(["noted"], {
      modelId: "gemini-2.5-pro",
      provider: "openai-compatible.chat",
    });
    const compatGeminiSession = coreTestSession({
      agent: {
        defaultTools: false,
        harness: sandboxAttachmentsHarness,
        model: compatGeminiModel.model,
      },
      hostPorts: compatGeminiHost.hostPorts,
      sessionId: "clock2-openai-compatible-gemini",
      steps: [],
    });
    const compatRes = await compatGeminiSession.deliver({
      message: [
        { text: "Review attachments", type: "text" },
        { data: mp4Bytes, filename: "demo.mp4", mediaType: "video/mp4", type: "file" },
        { data: mp3Bytes, filename: "voice.mp3", mediaType: "audio/mpeg", type: "file" },
        { data: pdfBytes, filename: "survey.pdf", mediaType: "application/pdf", type: "file" },
      ],
    });
    expect(compatRes.status).toBe("idle");
    const compatUser = compatGeminiModel.calls[0]!.prompt.find((m) => m.role === "user");
    const compatParts = Array.isArray(compatUser?.content) ? compatUser.content : [];
    expect(compatParts.some((p) => p.type === "file")).toBe(false);
    expect(JSON.stringify(compatParts)).toContain("(video/mp4)");
    expect(JSON.stringify(compatParts)).toContain("(audio/mpeg)");
    expect(JSON.stringify(compatParts)).toContain("(application/pdf)");

    for (const [id, modelId, provider] of [
      ["anthropic-pdf", "anthropic/claude-opus-4-6", "gateway"],
      ["openai-pdf", "openai/gpt-5.4", "openai.responses"],
    ] as const) {
      const host = sandboxAttachmentHost();
      const model = createScriptedModel(["read pdf"], { modelId, provider });
      const session = coreTestSession({
        agent: {
          defaultTools: false,
          harness: sandboxAttachmentsHarness,
          model: model.model,
        },
        hostPorts: host.hostPorts,
        sessionId: `clock2-${id}`,
        steps: [],
      });
      const res = await session.deliver({
        message: [
          { text: "Summarize PDF", type: "text" },
          { data: pdfBytes, filename: "survey.pdf", mediaType: "application/pdf", type: "file" },
        ],
      });
      expect(res.status).toBe("idle");
      const userMsg = model.calls[0]!.prompt.find((m) => m.role === "user");
      const parts = Array.isArray(userMsg?.content) ? userMsg.content : [];
      expect(parts.filter((p) => p.type === "file").map((p) => p.mediaType)).toEqual([
        "application/pdf",
      ]);
    }
  });

  it("Clock 2: sandboxAttachmentsHarness allocates Gemini 12 MiB encoded media budget newest-first across turns", async () => {
    const makeMp4 = (bytes: number): Uint8Array => {
      const buf = new Uint8Array(bytes);
      buf.set([
        0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02,
        0x00, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
      ]);
      return buf;
    };
    const oldClip = makeMp4(8 * 1024 * 1024);
    const newClip = makeMp4(3 * 1024 * 1024);

    const host = sandboxAttachmentHost();
    const model = createScriptedModel(["saw first clip", "saw newest clip"], {
      modelId: "google/gemini-2.5-pro",
      provider: "gateway",
    });
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: sandboxAttachmentsHarness,
        model: model.model,
      },
      hostPorts: host.hostPorts,
      sessionId: "clock2-gemini-newest-first",
      steps: [],
    });

    const turn1 = await session.deliver({
      message: [
        { text: "First clip", type: "text" },
        { data: oldClip, filename: "old.mp4", mediaType: "video/mp4", type: "file" },
      ],
    });
    expect(turn1.status).toBe("idle");
    const turn1Users = model.calls[0]!.prompt.filter((m) => m.role === "user");
    const turn1Parts = Array.isArray(turn1Users[0]?.content) ? turn1Users[0].content : [];
    expect(turn1Parts.filter((p) => p.type === "file")).toHaveLength(1);

    const turn2 = await session.deliver({
      message: [
        { text: "Second clip", type: "text" },
        { data: newClip, filename: "new.mp4", mediaType: "video/mp4", type: "file" },
      ],
    });
    expect(turn2.status).toBe("idle");
    const turn2Users = model.calls[1]!.prompt.filter((m) => m.role === "user");
    expect(turn2Users).toHaveLength(2);
    const olderParts = Array.isArray(turn2Users[0]?.content) ? turn2Users[0].content : [];
    const newerParts = Array.isArray(turn2Users[1]?.content) ? turn2Users[1].content : [];
    expect(olderParts.some((p) => p.type === "file")).toBe(false);
    expect(JSON.stringify(olderParts)).toContain("(video/mp4)");
    expect(newerParts.filter((p) => p.type === "file").map((p) => p.mediaType)).toEqual([
      "video/mp4",
    ]);
  });

  it("Clock 2: missing recent Gemini media does not consume inline budget from valid older media", async () => {
    const makeMp4 = (bytes: number): Uint8Array => {
      const buf = new Uint8Array(bytes);
      buf.set([
        0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02,
        0x00, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
      ]);
      return buf;
    };
    const oldClip = makeMp4(8 * 1024 * 1024);
    const missingRecentClip = makeMp4(3 * 1024 * 1024);

    const storage = memory();
    const host1 = sandboxAttachmentHost({ id: "sandbox-snapshot-1" });
    const model1 = createScriptedModel(["turn 1", "turn 2"], {
      modelId: "google/gemini-2.5-pro",
      provider: "gateway",
    });
    const session1 = coreTestSession({
      agent: {
        defaultTools: false,
        harness: sandboxAttachmentsHarness,
        model: model1.model,
      },
      hostPorts: host1.hostPorts,
      sessionId: "clock2-gemini-missing-budget",
      steps: [],
      storage,
    });

    await session1.deliver({
      message: [
        { text: "Older valid clip", type: "text" },
        { data: oldClip, filename: "old.mp4", mediaType: "video/mp4", type: "file" },
      ],
    });
    const oldFiles = new Map(host1.sandbox.files);
    const oldFileBytes = new Map(host1.sandbox.fileBytes);
    await session1.deliver({
      message: [
        { text: "Recent clip", type: "text" },
        { data: missingRecentClip, filename: "recent.mp4", mediaType: "video/mp4", type: "file" },
      ],
    });
    await session1.close();

    const host2 = sandboxAttachmentHost({ id: "sandbox-snapshot-2" });
    Object.assign(host2.sandbox.access, { currentGeneration: () => 2 });
    for (const [k, v] of oldFiles) host2.sandbox.files.set(k, v);
    for (const [k, v] of oldFileBytes) host2.sandbox.fileBytes.set(k, v);
    const model2 = createScriptedModel(["turn 3"], {
      modelId: "google/gemini-2.5-pro",
      provider: "gateway",
    });
    const session2 = coreTestSession({
      agent: {
        defaultTools: false,
        harness: sandboxAttachmentsHarness,
        model: model2.model,
      },
      hostPorts: host2.hostPorts,
      sessionId: "clock2-gemini-missing-budget",
      steps: [],
      storage,
    });

    await session2.deliver({ message: "Revisit the older clip" });
    await session2.close();
    const turn3Users = model2.calls[0]!.prompt.filter((m) => m.role === "user");
    const olderParts = Array.isArray(turn3Users[0]?.content) ? turn3Users[0].content : [];
    const missingParts = Array.isArray(turn3Users[1]?.content) ? turn3Users[1].content : [];
    expect(olderParts.filter((p) => p.type === "file").map((p) => p.mediaType)).toEqual([
      "video/mp4",
    ]);
    expect(missingParts.some((p) => p.type === "file")).toBe(false);
    expect(JSON.stringify(missingParts)).toContain("FileNotFound");
  });

  it("Clock 1: toolResult keeps ctx.input as turn prompt while exposing ctx.toolInput and ctx.error on failed calls", async () => {
    class ServiceUnavailableError extends Error {
      constructor(message: string) {
        super(message);
        this.name = "ServiceUnavailableError";
      }
    }

    const seen: {
      readonly error: unknown;
      readonly input: string;
      readonly outcome: string;
      readonly toolInput: unknown;
    }[] = [];
    const errorMapper = defineHarness({
      async toolResult(ctx, below) {
        seen.push({
          error: ctx.error,
          input: ctx.input,
          outcome: ctx.outcome,
          toolInput: ctx.toolInput,
        });
        if (ctx.outcome === "error" && ctx.error?.name === "ServiceUnavailableError") {
          const itemId =
            typeof ctx.toolInput === "object" && ctx.toolInput !== null
              ? (ctx.toolInput as { readonly itemId?: string }).itemId
              : undefined;
          return {
            type: "json",
            value: {
              errorCode: "unavailable",
              ...(itemId !== undefined && { itemId }),
              ok: false,
            },
          };
        }
        return await below();
      },
    });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: errorMapper,
        tools: {
          fetch_item: defineTool({
            description: "Fetch an item by id.",
            execute: async ({ itemId }) => {
              if (itemId === "missing_42") {
                throw new ServiceUnavailableError("upstream 503");
              }
              return { itemId, ok: true };
            },
            inputSchema: z.object({ itemId: z.string() }),
          }),
        },
      },
      sessionId: "clock1-tool-result-input-error",
      steps: [
        { toolCall: { id: "c-ok", input: { itemId: "item_1" }, name: "fetch_item" } },
        { toolCall: { id: "c-err", input: { itemId: "missing_42" }, name: "fetch_item" } },
        "Handled both items.",
      ],
    });

    const res = await session.send("Fetch both items.");
    expect(res.status).toBe("idle");
    expect(seen).toEqual([
      {
        error: undefined,
        input: "Fetch both items.",
        outcome: "ok",
        toolInput: { itemId: "item_1" },
      },
      {
        error: {
          code: "ACTION_RESULT_FAILED",
          message: "upstream 503",
          name: "ServiceUnavailableError",
        },
        input: "Fetch both items.",
        outcome: "error",
        toolInput: { itemId: "missing_42" },
      },
    ]);

    const toolResults = session.calls[2]!.prompt.flatMap((m) =>
      m.role === "tool" ? m.content.filter((p) => p.type === "tool-result") : [],
    );
    const failedPart = toolResults.find((p) => p.toolCallId === "c-err");
    expect(failedPart?.output).toEqual({
      type: "error-json",
      value: { errorCode: "unavailable", itemId: "missing_42", ok: false },
    });
  });
});
