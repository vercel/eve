import { registrySetupBlocker } from "#setup/registry-setup-client.js";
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
  | { version: 1; type: "failed"; item: string; message: string }
  | ({ version: 1; type: "blocked" } & RegistrySetupBlocker);

export type SetupFailureContext =
  | { kind: "integration"; item: string; command: string }
  | {
      kind: "registry";
      item: string;
      installed: boolean;
      completedItems?: readonly string[];
      answers?: Readonly<Record<string, unknown>>;
      command: string;
    };

export function setupFailureEvent(
  error: unknown,
  context: SetupFailureContext,
): { event: HeadlessSetupEvent | HeadlessIntegrationSetupEvent; exitCode: 1 | 2 } {
  const blocker = registrySetupBlocker(error, { command: context.command });
  if (context.kind === "integration") {
    if (blocker !== undefined) {
      return {
        event: { version: 1, type: "blocked", ...blocker },
        exitCode: 2,
      };
    }
    return {
      event: {
        version: 1,
        type: "failed",
        item: context.item,
        message: error instanceof Error ? error.message : String(error),
      },
      exitCode: 1,
    };
  }
  const completedItems = context.completedItems ?? [];
  if (blocker !== undefined) {
    return {
      event: {
        version: 1,
        type: "blocked",
        item: context.item,
        installed: context.installed,
        completedItems,
        ...blocker,
        next: headlessSetupContinuation({
          item: context.item,
          installed: context.installed,
          answers: context.answers,
          question: blocker.status === "input_required" ? blocker.question : undefined,
        }),
      },
      exitCode: 2,
    };
  }
  return {
    event: {
      version: 1,
      type: "failed",
      item: context.item,
      completedItems,
      message: error instanceof Error ? error.message : String(error),
      next: headlessSetupContinuation({
        item: context.item,
        installed: context.installed,
        answers: context.answers,
      }),
    },
    exitCode: 1,
  };
}

export function reportHeadlessSetupCompletion(input: {
  logger: { log(message: string): void };
  item: string;
  completion: RegistrySetupCompletion | false;
  nonInteractive: boolean | undefined;
}): RegistrySetupCompletion | undefined {
  if (input.completion === false) return undefined;
  if (input.nonInteractive === true) {
    const base = {
      version: 1 as const,
      type: "completed" as const,
      item: input.item,
      completedItems: [input.item],
    };
    input.logger.log(
      serializeHeadlessSetupEvent(
        input.completion.deploymentRequired === true
          ? {
              ...base,
              deploymentRequired: true as const,
              next: { command: "eve", args: ["deploy"] },
            }
          : base,
      ),
    );
  }
  return input.completion;
}

export function serializeHeadlessSetupEvent(
  event: HeadlessSetupEvent | HeadlessIntegrationSetupEvent,
): string {
  return JSON.stringify(event);
}
