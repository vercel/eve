import { createHeadlessPrompter } from "#setup/headless.js";
import type { Prompter } from "#setup/prompter.js";
import type {
  RegistrySetupBlocker,
  RegistrySetupCompletion,
} from "#setup/registry-setup-protocol.js";

export interface HeadlessSetupCommand {
  command: string;
  args: readonly string[];
}

export type HeadlessSetupEvent =
  | { version: 1; type: "progress"; level?: "warning"; message: string }
  | {
      version: 1;
      type: "external_action";
      id: string;
      blocking: true;
      message: string;
      url: string;
      userCode?: string;
    }
  | { version: 1; type: "external_action_resolved"; id: string }
  | {
      version: 1;
      type: "completed";
      item: string;
      completedItems: readonly string[];
      deploymentRequired?: true;
      next?: HeadlessSetupCommand;
    }
  | ({
      version: 1;
      type: "blocked";
      item: string;
      installed: boolean;
      completedItems: readonly string[];
      next: HeadlessSetupCommand;
    } & RegistrySetupBlocker)
  | {
      version: 1;
      type: "failed";
      item: string;
      completedItems: readonly string[];
      message: string;
      failureCode?: "pnpm_build_policy" | "dependency_install";
      rolledBack?: boolean;
      changed?: readonly string[];
      next?: HeadlessSetupCommand;
    }
  | {
      version: 1;
      type: "cancelled";
      item: string;
      completedItems: readonly string[];
      next?: HeadlessSetupCommand;
    };

export function headlessSetupContinuation(input: {
  item: string;
  installed: boolean;
  answers?: Readonly<Record<string, unknown>>;
  question?: Extract<RegistrySetupBlocker, { status: "input_required" }>["question"];
}): HeadlessSetupCommand {
  const answers = Object.entries(input.answers ?? {}).flatMap(([key, value]) => [
    "--answer",
    `${key}=${JSON.stringify(value)}`,
  ]);
  const nextAnswer =
    input.question?.kind === "environment"
      ? []
      : input.question === undefined
        ? []
        : ["--answer", `${input.question.key}=<JSON value>`];
  return {
    command: "eve",
    args: [
      "add",
      input.item,
      "--non-interactive",
      ...(input.installed ? ["--skip-install"] : []),
      ...answers,
      ...nextAnswer,
    ],
  };
}

type HeadlessIntegrationSetupEvent =
  | {
      version: 1;
      type: "external_action";
      id: string;
      blocking: true;
      message: string;
      url: string;
      userCode?: string;
    }
  | { version: 1; type: "external_action_resolved"; id: string }
  | { version: 1; type: "completed"; item: string }
  | { version: 1; type: "cancelled"; item: string }
  | ({ version: 1; type: "blocked" } & RegistrySetupBlocker);

export function reportHeadlessSetupCompletion(input: {
  logger: { log(message: string): void };
  item: string;
  completion: RegistrySetupCompletion | false;
  nonInteractive: boolean | undefined;
}): RegistrySetupCompletion | undefined {
  if (input.completion === false) return undefined;
  if (input.nonInteractive === true) {
    writeHeadlessSetupEvent(input.logger, {
      version: 1,
      type: "completed",
      item: input.item,
      completedItems: [input.item],
      ...(input.completion.deploymentRequired === true
        ? { deploymentRequired: true as const, next: { command: "eve", args: ["deploy"] } }
        : {}),
    });
  }
  return input.completion;
}

export function writeHeadlessSetupEvent(
  logger: { log(message: string): void },
  event: HeadlessSetupEvent | HeadlessIntegrationSetupEvent,
): void {
  logger.log(JSON.stringify(event));
}

function forwardedHeadlessSetupEvent(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const event = parsed as { version?: unknown; type?: unknown };
  if (
    event.version !== 1 ||
    (event.type !== "external_action" &&
      event.type !== "external_action_resolved" &&
      event.type !== "progress")
  ) {
    return undefined;
  }
  return JSON.stringify(parsed);
}

export function createHeadlessSetupPrompter(logger: { log(message: string): void }): Prompter {
  const base = createHeadlessPrompter(() => {});
  const emitProgress = (message: string, level?: "warning"): void => {
    if (message.trim().length === 0) return;
    const event: Extract<HeadlessSetupEvent, { type: "progress" }> = {
      version: 1,
      type: "progress",
      message,
    };
    if (level !== undefined) event.level = level;
    writeHeadlessSetupEvent(logger, event);
  };
  return {
    ...base,
    note: (message, title, options) =>
      emitProgress(
        title ? `${title}: ${message}` : message,
        options?.tone === "warning" ? "warning" : undefined,
      ),
    intro: (title, subtitle) => emitProgress(subtitle ? `${title}: ${subtitle}` : title),
    outro: (message) => emitProgress(message),
    log: {
      message: (text) => emitProgress(text),
      info: (text) => emitProgress(text),
      success: (text) => emitProgress(text),
      warning: (text) => emitProgress(text, "warning"),
      error: (text) => emitProgress(text, "warning"),
      commandOutput: (text) => {
        const event = forwardedHeadlessSetupEvent(text);
        if (event !== undefined) logger.log(event);
      },
    },
  };
}
