import type { SetupPrerequisite } from "#setup/integrations/shared/prerequisite.js";
import { HumanActionRequiredError } from "#setup/human-action.js";
import type { Prompter } from "#setup/prompter.js";
import type { RegistrySetupCompletion } from "#setup/registry-setup-protocol.js";
import { WizardCancelledError } from "#setup/step.js";
import { withSpinner } from "#setup/with-spinner.js";

import { createRegistrySession, type RegistrySessionResult } from "./registry-session.js";

export interface RegistryCatalogItem {
  address: string;
  name: string;
  title?: string;
  type?: string;
  description?: string;
  source: string;
}

export interface RegistryCatalogResult {
  items: RegistryCatalogItem[];
  total: number;
  errors: Array<{ message: string; registry: string }>;
}

export interface RegistrySetupIncomplete {
  resumeCommand: string;
  reason?: string;
  prerequisite?: SetupPrerequisite;
}

export interface RegistryInstallOptions {
  skipInstall?: boolean;
  overwrite?: boolean;
  skipSetup?: boolean;
  yes?: boolean;
  nonInteractive?: boolean;
  answers?: Record<string, unknown>;
  silent?: boolean;
  prompter?: Prompter;
  signal?: AbortSignal;
}

export interface RegistryInstallResult {
  output: readonly string[];
  setup?: RegistrySetupCompletion;
  setupIncomplete?: RegistrySetupIncomplete;
}

type Item = RegistryCatalogItem;
function label(item: Item): string {
  return item.name;
}

export interface RegistryFlowDeps {
  browseRegistryCatalog: (appRoot: string) => Promise<RegistryCatalogResult>;
  installRegistryItem: (
    appRoot: string,
    item: string,
    options?: RegistryInstallOptions,
  ) => Promise<RegistryInstallResult>;
  detectDeployment: (typeof import("#setup/project-resolution.js"))["detectDeployment"];
  runDeployFlow: (typeof import("./deploy.js"))["runDeployFlow"];
}

export class RegistryFlowFailedError extends Error {
  readonly completed: RegistrySessionResult;

  constructor(error: unknown, completed: RegistrySessionResult) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
    this.name = "RegistryFlowFailedError";
    this.completed = completed;
  }
}

function hasSettledOutcomes(
  result: RegistrySessionResult | undefined,
): result is RegistrySessionResult {
  return result !== undefined && result.outcomes.length > 0;
}

export type RegistryFlowRequiredDeps = Pick<
  RegistryFlowDeps,
  "browseRegistryCatalog" | "installRegistryItem"
> &
  Partial<Omit<RegistryFlowDeps, "browseRegistryCatalog" | "installRegistryItem">>;

export async function runRegistryFlow(input: {
  appRoot: string;
  installRoot?: string;
  prompter: Prompter;
  signal?: AbortSignal;
  initialAddress?: string;
  skipInstall?: boolean;
  onScreen?: (input: { screen: "registry_install"; registrySelectedCount?: number }) => void;
  onItemStart?: (item: Item, index: number, total: number) => void;
  runItem?<T>(task: (signal?: AbortSignal) => Promise<T>): Promise<T>;
  deps: RegistryFlowRequiredDeps;
}): Promise<{ kind: "done"; result: RegistrySessionResult } | { kind: "cancelled" }> {
  let session: ReturnType<typeof createRegistrySession> | undefined;
  try {
    const initialAddress = input.initialAddress?.trim();
    let items: Item[];
    if (initialAddress !== undefined && initialAddress !== "") {
      items = [{ address: initialAddress, name: initialAddress, source: "Registry" }];
    } else {
      const { browseRegistryCatalog } = input.deps;
      const catalogResult = await withSpinner(input.prompter, "Loading registry…", () =>
        browseRegistryCatalog(input.appRoot),
      );
      const catalog = [...catalogResult.items];
      const address = await input.prompter.select({
        message: "Add to your agent",
        search: true,
        options: catalog.map((item) => ({
          value: item.address,
          label: item.name,
          hint: item.address,
          keywords: [item.title ?? "", item.description ?? ""],
        })),
        notices: catalogResult.errors.map((error) => ({
          tone: "warning" as const,
          text: `${error.registry}: ${error.message}`,
        })),
      });
      const item = catalog.find((item) => item.address === address);
      if (item === undefined)
        throw new Error("That registry item is no longer available. Run /add to try again.");
      items = [item];
    }

    const { installRegistryItem } = input.deps;
    const installRoot = input.installRoot ?? input.appRoot;
    const detectDeployment =
      input.deps?.detectDeployment ??
      (await import("#setup/project-resolution.js")).detectDeployment;
    const runDeployFlow = input.deps?.runDeployFlow ?? (await import("./deploy.js")).runDeployFlow;
    session = createRegistrySession({ detectDeployment, runDeployFlow });
    input.onScreen?.({ screen: "registry_install" });
    const activeSession = session;
    for (const [index, item] of items.entries()) {
      input.signal?.throwIfAborted();
      input.onItemStart?.(item, index, items.length);
      try {
        const install = (signal = input.signal) =>
          installRegistryItem(installRoot, item.address, {
            silent: true,
            ...(input.skipInstall === true && { skipInstall: true }),
            prompter: input.prompter,
            signal,
          });
        const run = () => (input.runItem === undefined ? install() : input.runItem(install));
        const installed = await (input.prompter.withExclusiveTerminal?.(run) ?? run());
        if (installed.setupIncomplete !== undefined) {
          activeSession.addIncomplete(label(item), {
            address: item.address,
            ...installed.setupIncomplete,
          });
        } else {
          activeSession.add(label(item), installed.output, installed.setup);
        }
      } catch (error) {
        input.signal?.throwIfAborted();
        if (error instanceof WizardCancelledError) {
          activeSession.addCancellation(label(item));
          continue;
        }
        if (error instanceof HumanActionRequiredError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const failureMessage = message.trim() || "Installation failed.";
        activeSession.addFailure(label(item), failureMessage);
      }
    }
    return {
      kind: "done",
      result: await activeSession.continueAfterInstall({
        appRoot: input.appRoot,
        prompter: input.prompter,
        signal: input.signal,
      }),
    };
  } catch (error) {
    if (error instanceof WizardCancelledError) {
      const settled = session?.result();
      return hasSettledOutcomes(settled)
        ? { kind: "done", result: { ...settled, cancelled: true } }
        : { kind: "cancelled" };
    }
    const settled = session?.result();
    if (hasSettledOutcomes(settled)) {
      throw new RegistryFlowFailedError(error, settled);
    }
    throw error;
  }
}
