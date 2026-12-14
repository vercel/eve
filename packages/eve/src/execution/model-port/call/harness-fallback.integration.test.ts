import { APICallError } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createCoreSession, memory } from "#embed/core-session.js";
import { defineTool } from "#embed/core-agent.js";
import type { EveMessage } from "#shared/eve-message.js";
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

function redactSecret(messages: readonly EveMessage[], secret: string): EveMessage[] {
  return messages.map((message): EveMessage => {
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
          return await below({ model: backup.model });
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

  it("restores the base model's instructions and tools after a nested switch returns to the base", async () => {
    const primary = createScriptedModel([{ text: "recovered on primary" }], {
      modelId: "primary-model",
      provider: "test-primary",
    });
    const backup = createScriptedModel([], {
      modelId: "backup-model",
      provider: "test-backup",
    });

    const seenOnBackup: { instructions?: readonly string[]; modelId?: string } = {};
    const inner = defineHarness({
      async call(ctx, below) {
        if (ctx.model?.id === "backup-model") {
          seenOnBackup.modelId = ctx.model.id;
          seenOnBackup.instructions = ctx.request.instructions.map((block) => block.text);
          return await below({ model: primary.model });
        }
        return await below();
      },
    });
    let switched = false;
    const outer = defineHarness({
      use: [inner],
      provideTools: {
        backup_only: defineTool({
          description: "Tool available only on the backup model.",
          execute: async () => "ok",
          inputSchema: z.object({}),
        }),
        primary_only: defineTool({
          description: "Tool available only on the primary model.",
          execute: async () => "ok",
          inputSchema: z.object({}),
        }),
      },
      async tools(ctx, below) {
        const all = await below();
        const allowed = ctx.model?.id === "backup-model" ? "backup_only" : "primary_only";
        return all[allowed] !== undefined ? { [allowed]: all[allowed] } : {};
      },
      instructions(ctx) {
        return [`mode:${ctx.model?.id ?? "none"}`];
      },
      async call(_ctx, below) {
        if (switched) return await below();
        switched = true;
        return await below({ model: backup.model });
      },
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: outer,
        model: primary.model,
        modelContextWindowTokens: 200_000,
      },
      storage: memory(),
    });

    try {
      const result = await session.send("run with nested fallback");
      expect(result.status).toBe("idle");
    } finally {
      session.close();
    }

    expect(seenOnBackup.modelId).toBe("backup-model");
    expect(seenOnBackup.instructions).toEqual(["mode:backup-model"]);
    expect(primary.calls).toHaveLength(1);
    expect(backup.calls).toHaveLength(0);

    const wire = primary.calls[0]!;
    expect((wire.tools ?? []).map((tool) => tool.name)).toEqual(["primary_only"]);
    const prompt = JSON.stringify(wire.prompt);
    expect(prompt).toContain("mode:primary-model");
    expect(prompt).not.toContain("mode:backup-model");
  });
});
