import type { MockLanguageModelV4 } from "ai/test";

import { TASK_RESULT_TAG, TASKS_NOTE_LABEL } from "#execution/tasks/render.js";

export type BootstrapGenerateOptions = Parameters<MockLanguageModelV4["doGenerate"]>[0];
export type BootstrapPrompt = BootstrapGenerateOptions["prompt"];
export type BootstrapGenerateResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;
type BootstrapStreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
type BootstrapStreamPart =
  BootstrapStreamResult["stream"] extends ReadableStream<infer TPart> ? TPart : never;

const BOOTSTRAP_RESPONSE_TIMESTAMP = new Date("2026-03-16T00:00:00.000Z");

export function createBootstrapGenerateResult(input: {
  readonly inputTokens: number;
  readonly modelId: string;
  readonly outputTokens: number;
  readonly text: string;
}): BootstrapGenerateResult {
  return {
    content: [
      {
        text: input.text,
        type: "text",
      },
    ],
    finishReason: { raw: undefined, unified: "stop" },
    response: {
      id: "bootstrap-response",
      modelId: input.modelId,
      timestamp: BOOTSTRAP_RESPONSE_TIMESTAMP,
    },
    usage: {
      inputTokens: {
        cacheRead: 0,
        cacheWrite: 0,
        noCache: input.inputTokens,
        total: input.inputTokens,
      },
      outputTokens: {
        reasoning: 0,
        text: input.outputTokens,
        total: input.outputTokens,
      },
    },
    warnings: [],
  };
}

export function createBootstrapStreamResult(
  result: BootstrapGenerateResult,
): BootstrapStreamResult {
  const parts: BootstrapStreamPart[] = [
    {
      type: "stream-start",
      warnings: result.warnings,
    },
  ];

  if (result.response !== undefined) {
    parts.push({
      ...result.response,
      type: "response-metadata",
    });
  }

  let textPartIndex = 0;

  for (const part of result.content) {
    switch (part.type) {
      case "text": {
        const id = `text_${textPartIndex}`;
        textPartIndex += 1;

        parts.push({
          id,
          type: "text-start",
        });

        if (part.text.length > 0) {
          parts.push({
            delta: part.text,
            id,
            type: "text-delta",
          });
        }

        parts.push({
          id,
          type: "text-end",
        });
        break;
      }
      case "tool-call":
        parts.push(part);
        break;
      default:
        break;
    }
  }

  parts.push({
    finishReason: result.finishReason,
    type: "finish",
    usage: result.usage,
  });

  return {
    stream: new ReadableStream<BootstrapStreamPart>({
      start(controller) {
        for (const part of parts) {
          controller.enqueue(part);
        }

        controller.close();
      },
    }),
  };
}

export function estimateTokenCount(value: string): number {
  return Math.max(1, Math.ceil(value.trim().length / 4));
}

export function getPromptContentText(content: BootstrapPrompt[number]["content"]): string {
  if (typeof content === "string") {
    return content;
  }

  return content
    .flatMap((part: BootstrapPrompt[number]["content"][number]) => {
      if (typeof part === "string") {
        return [part];
      }

      switch (part.type) {
        case "text":
          return [part.text];
        default:
          return [];
      }
    })
    .join("");
}

export function getLastUserPromptText(prompt: BootstrapPrompt): string | null {
  for (const message of [...prompt].reverse()) {
    if (message.role !== "user") {
      continue;
    }

    const text = getPromptContentText(message.content).trim();

    if (isFrameworkAnnouncementText(text)) {
      continue;
    }

    if (text.length > 0) {
      return text;
    }
  }

  return null;
}

export function isFrameworkAnnouncementText(text: string): boolean {
  return text.startsWith(TASKS_NOTE_LABEL) || text.startsWith(TASK_RESULT_TAG);
}

export function getPromptText(prompt: BootstrapPrompt): string {
  return prompt
    .map((message: BootstrapPrompt[number]) => getPromptContentText(message.content))
    .join(" ");
}
