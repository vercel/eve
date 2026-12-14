import { APICallError, type LanguageModel } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createCoreSession, memory } from "#embed/core-session.js";
import { defineTool } from "#embed/core-agent.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import { defineHarness, isModelCallError } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";

function apiError(statusCode: number, message: string): APICallError {
  return new APICallError({
    isRetryable: false,
    message,
    requestBodyValues: {},
    responseBody: JSON.stringify({ error: { message } }),
    statusCode,
    url: "https://example.invalid/v1/messages",
  });
}

function redactSecret(messages: readonly EveModelMessage[], secret: string): EveModelMessage[] {
  return messages.map((message): EveModelMessage => {
    if (message.role === "tool") return message;
    if (typeof message.content === "string") {
      return { ...message, content: message.content.replaceAll(secret, "[REDACTED]") };
    }
    if (message.role === "user") {
      return {
        ...message,
        content: message.content.map((part) =>
          part.type === "text"
            ? { ...part, text: part.text.replaceAll(secret, "[REDACTED]") }
            : part,
        ),
      };
    }
    return {
      ...message,
      content: message.content.map((part) =>
        part.type === "text" ? { ...part, text: part.text.replaceAll(secret, "[REDACTED]") } : part,
      ),
    };
  });
}

describe("harness fallback, request redaction, and output sizing regressions", () => {
  it("refreshes model-dependent instructions and tools for downstream call(), request(), and wire on fallback without leaking stale descendant overrides", async () => {
    const primary = createScriptedModel([{ error: apiError(401, "invalid api key") }], {
      modelId: "primary-model",
      provider: "test-primary",
    });
    const backup = createScriptedModel([{ text: "recovered on backup" }], {
      modelId: "backup-model",
      provider: "test-backup",
    });
    const uncredentialedBackup = createScriptedModel(
      [{ error: apiError(500, "fallback bypassed host modelCredentials") }],
      {
        modelId: "uncredentialed-backup-model",
        provider: "test-uncredentialed",
      },
    );

    const downstreamSeen: {
      readonly instructions: readonly string[];
      readonly modelId: string;
      readonly providerOptions: unknown;
      readonly reasoning: unknown;
      readonly tools: readonly string[];
    }[] = [];
    const requestSeen: {
      readonly attempt: number;
      readonly instructions: readonly string[];
      readonly modelId: string;
      readonly providerOptions: unknown;
      readonly purpose: string;
      readonly reasoning: unknown;
      readonly tools: readonly string[];
    }[] = [];
    let turnContextCalls = 0;

    const downstream = defineHarness({
      async call(ctx, below) {
        downstreamSeen.push({
          instructions: ctx.request.instructions.map((block) => block.text),
          modelId: ctx.model.id,
          providerOptions: ctx.request.providerOptions,
          reasoning: ctx.request.reasoning,
          tools: Object.keys(ctx.request.tools).sort(),
        });
        if (ctx.model.id === "primary-model") {
          return await below({
            providerOptions: { custom: { stale: true } },
            reasoning: "high",
          });
        }
        return await below();
      },
      async request(ctx, below) {
        const req = await below();
        requestSeen.push({
          attempt: ctx.attempt,
          instructions: req.instructions.map((block) => block.text),
          modelId: ctx.model.id,
          providerOptions: req.providerOptions,
          purpose: ctx.purpose,
          reasoning: req.reasoning,
          tools: Object.keys(req.tools).sort(),
        });
        return req;
      },
    });

    const fallback = defineHarness({
      extends: false,
      provideTools: {
        backup_only: defineTool({
          description: "Tool available only on backup model.",
          execute: async () => "ok",
          inputSchema: z.object({}),
        }),
        primary_only: defineTool({
          description: "Tool available only on primary model.",
          execute: async () => "ok",
          inputSchema: z.object({}),
        }),
      },
      use: [downstream],
      async tools(ctx, below) {
        const all = await below();
        const allowed = ctx.model?.id === "backup-model" ? "backup_only" : "primary_only";
        return all[allowed] !== undefined ? { [allowed]: all[allowed] } : {};
      },
      instructions(ctx) {
        return [`mode:${ctx.model?.id ?? "none"}`];
      },
      turnContext() {
        turnContextCalls += 1;
        return [{ content: "anchored-once", role: "user" }];
      },
      async call(ctx, below) {
        try {
          return await below();
        } catch (error) {
          if (
            ctx.purpose !== "turn" ||
            !isModelCallError(error) ||
            error.reason.kind !== "auth" ||
            ctx.hasEmittedOutput
          ) {
            throw error;
          }
          return await below({ model: uncredentialedBackup.model });
        }
      },
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: fallback,
        model: primary.model,
        modelContextWindowTokens: 200_000,
      },
      hostPorts: {
        modelCredentials: {
          credentialedModel: async (resolved) => ({
            model:
              resolved === uncredentialedBackup.model ? backup.model : (resolved as LanguageModel),
          }),
          credentialFailureMessage: () => "",
          prepareModelSignIn: async () => {
            throw new Error("unexpected sign-in");
          },
        },
      },
      storage: memory(),
    });

    try {
      const result = await session.send("run with fallback");
      expect(result.status).toBe("idle");
    } finally {
      session.close();
    }

    expect(turnContextCalls).toBe(1);
    expect(downstreamSeen).toEqual([
      {
        instructions: ["mode:primary-model"],
        modelId: "primary-model",
        providerOptions: undefined,
        reasoning: undefined,
        tools: ["primary_only"],
      },
      {
        instructions: ["mode:backup-model"],
        modelId: "backup-model",
        providerOptions: undefined,
        reasoning: undefined,
        tools: ["backup_only"],
      },
    ]);
    expect(requestSeen).toEqual([
      {
        attempt: 1,
        instructions: ["mode:primary-model"],
        modelId: "primary-model",
        providerOptions: { custom: { stale: true } },
        purpose: "turn",
        reasoning: "high",
        tools: ["primary_only"],
      },
      {
        attempt: 2,
        instructions: ["mode:backup-model"],
        modelId: "backup-model",
        providerOptions: undefined,
        purpose: "turn",
        reasoning: undefined,
        tools: ["backup_only"],
      },
    ]);

    expect(uncredentialedBackup.calls).toHaveLength(0);
    expect(backup.calls).toHaveLength(1);
    const backupCall = backup.calls[0]!;
    expect((backupCall.tools ?? []).map((tool) => tool.name)).toEqual(["backup_only"]);
    const wirePrompt = JSON.stringify(backupCall.prompt);
    expect(wirePrompt).toContain("mode:backup-model");
    expect(wirePrompt).not.toContain("mode:primary-model");
    expect(
      (backupCall.providerOptions as Record<string, unknown> | undefined)?.custom,
    ).toBeUndefined();
  });

  it("redacts explicit retry replacement messages in request() with one-based attempts while leaving persisted history unmutated", async () => {
    const scripted = createScriptedModel(
      [{ error: apiError(400, "rejected first attempt") }, { text: "redacted ok" }],
      { modelId: "redact-model", provider: "test" },
    );

    const requestLog: { readonly attempt: number; readonly purpose: string }[] = [];

    const harness = defineHarness({
      extends: false,
      async call(ctx, below) {
        try {
          return await below();
        } catch (error) {
          if (!isModelCallError(error) || ctx.hasEmittedOutput) throw error;
          return await below({
            messages: [
              ...ctx.request.messages,
              { content: "Retry payload SECRET-TOKEN-42", role: "user" },
            ],
          });
        }
      },
      async request(ctx, below) {
        requestLog.push({ attempt: ctx.attempt, purpose: ctx.purpose });
        const req = await below();
        return {
          ...req,
          messages: redactSecret(req.messages, "SECRET-TOKEN-42"),
        };
      },
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness,
        model: scripted.model,
        modelContextWindowTokens: 200_000,
      },
      storage: memory(),
    });

    try {
      const result = await session.send("please run");
      expect(result.status).toBe("idle");

      const persisted = JSON.stringify(await session.history());
      expect(persisted).toContain("please run");
      expect(persisted).not.toContain("SECRET-TOKEN-42");
      expect(persisted).not.toContain("[REDACTED]");
    } finally {
      session.close();
    }

    expect(requestLog).toEqual([
      { attempt: 1, purpose: "turn" },
      { attempt: 2, purpose: "turn" },
    ]);
    expect(scripted.calls).toHaveLength(2);
    const retryWire = JSON.stringify(scripted.calls[1]!.prompt);
    expect(retryWire).toContain("[REDACTED]");
    expect(retryWire).not.toContain("SECRET-TOKEN-42");
  });

  it("omits discretionary maxOutputTokens under extends: false and honors explicit maxOutputTokens above 32768", async () => {
    const standaloneModel = createScriptedModel([{ text: "standalone ok" }], {
      modelId: "standalone-model",
      provider: "test",
    });
    const standaloneSession = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({ extends: false }),
        model: standaloneModel.model,
        modelContextWindowTokens: 200_000,
      },
      storage: memory(),
    });

    try {
      const result = await standaloneSession.send("no cap");
      expect(result.status).toBe("idle");
    } finally {
      standaloneSession.close();
    }

    expect(standaloneModel.calls).toHaveLength(1);
    expect(standaloneModel.calls[0]!.maxOutputTokens).toBeUndefined();

    const explicitModel = createScriptedModel([{ text: "explicit cap ok" }], {
      modelId: "explicit-cap-model",
      provider: "test",
    });
    const explicitSession = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          async call(_ctx, below) {
            return await below({ maxOutputTokens: 64_000 });
          },
        }),
        model: explicitModel.model,
        modelContextWindowTokens: 200_000,
      },
      storage: memory(),
    });

    try {
      const result = await explicitSession.send("large cap");
      expect(result.status).toBe("idle");
    } finally {
      explicitSession.close();
    }

    expect(explicitModel.calls).toHaveLength(1);
    expect(explicitModel.calls[0]!.maxOutputTokens).toBe(64_000);
  });

  it("compacts and retries when a single first user message overflows the context window", async () => {
    const scripted = createScriptedModel(
      [
        { error: apiError(400, "This model's maximum context length is 8192 tokens") },
        { text: "compacted first input ok" },
      ],
      { modelId: "overflow-first-model", provider: "test" },
    );

    const seenLengths: number[] = [];
    const harness = defineHarness({
      async compact(ctx) {
        if (!ctx.overflow) return undefined;
        seenLengths.push(ctx.history.length);
        return [{ content: "shortened first input", kind: "user", role: "user" }];
      },
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness,
        model: scripted.model,
        modelContextWindowTokens: 200_000,
      },
      storage: memory(),
    });

    const oversized = "x".repeat(4_000);
    try {
      const result = await session.send(oversized);
      expect(result.status).toBe("idle");

      const persisted = JSON.stringify(await session.history());
      expect(persisted).toContain("shortened first input");
      expect(persisted).not.toContain("x".repeat(100));
    } finally {
      session.close();
    }

    expect(seenLengths).toEqual([1]);
    expect(scripted.calls).toHaveLength(2);
    const retryWire = JSON.stringify(scripted.calls[1]!.prompt);
    expect(retryWire).toContain("shortened first input");
    expect(retryWire).not.toContain("x".repeat(100));
  });

  it("does not loop when compact returns undefined on first-message overflow", async () => {
    const scripted = createScriptedModel(
      [
        { error: apiError(400, "This model's maximum context length is 8192 tokens") },
        { text: "should never retry" },
      ],
      { modelId: "overflow-noop-model", provider: "test" },
    );

    let compactCalls = 0;
    const harness = defineHarness({
      async compact(ctx) {
        if (!ctx.overflow) return undefined;
        compactCalls += 1;
        return undefined;
      },
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness,
        model: scripted.model,
        modelContextWindowTokens: 200_000,
      },
      storage: memory(),
    });

    try {
      const result = await session.send("first message overflow");
      expect(result.status).toBe("idle");
    } finally {
      session.close();
    }

    expect(compactCalls).toBe(1);
    expect(scripted.calls).toHaveLength(1);
  });

  it("refreshes instructions and tools when nested call layers switch A -> B -> A", async () => {
    const modelA = createScriptedModel([{ text: "answered by A" }], {
      modelId: "model-a",
      provider: "test",
    });
    const modelB = createScriptedModel([{ text: "answered by B" }], {
      modelId: "model-b",
      provider: "test",
    });

    const outer = defineHarness([
      {
        call: (_ctx, below) => below({ model: modelB.model }),
      },
      {
        call: (_ctx, below) => below({ model: modelA.model }),
        instructions: async (ctx, below) => [
          ...(await below()),
          `INSTRUCTION_FOR_${ctx.model?.id ?? "none"}`,
        ],
        provideTools: {
          tool_a: defineTool({
            description: "Tool for A.",
            execute: async () => "a",
            inputSchema: {},
          }),
          tool_b: defineTool({
            description: "Tool for B.",
            execute: async () => "b",
            inputSchema: {},
          }),
        },
        tools: async (ctx, below) => {
          const all = await below();
          const wanted = ctx.model?.id === "model-b" ? "tool_b" : "tool_a";
          return all[wanted] !== undefined ? { [wanted]: all[wanted] } : {};
        },
      },
    ]);

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: outer,
        model: modelA.model,
      },
      storage: memory(),
    });

    try {
      const result = await session.send("ping");
      expect(result.status).toBe("idle");
    } finally {
      session.close();
    }

    expect(modelB.calls).toHaveLength(0);
    expect(modelA.calls).toHaveLength(1);
    const systemText = JSON.stringify(modelA.calls[0]!.prompt);
    expect(systemText).toContain("INSTRUCTION_FOR_model-a");
    expect(systemText).not.toContain("INSTRUCTION_FOR_model-b");
    const toolNames = (modelA.calls[0]!.tools ?? []).map((tool) => tool.name);
    expect(toolNames).toEqual(["tool_a"]);
  });
});
