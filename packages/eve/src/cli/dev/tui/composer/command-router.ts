import { renderApplicationInfo } from "#cli/commands/info.js";
import type { CommandLifecycle } from "#cli/shutdown.js";
import type { SessionStore } from "#client/session-store.js";
import { activeTurn, session } from "#protocol/session-projection/public-view.js";
import type { inspectApplication } from "#services/inspect-application.js";
import type { Delivery } from "#shared/delivery.js";
import { toErrorMessage } from "#shared/errors.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";

import type {
  AgentTUIRenderer,
  CommandPresentation,
  PromptCommandHandler,
  PromptCommandHandlerContext,
  PromptCommandOutcome,
} from "../contracts.js";
import { formatStrandedSessionNotice, isInterruptedError } from "../session/errors.js";
import { parseLogDisplayMode } from "../log-display-mode.js";
import {
  formatPromptCommandHelp,
  type PromptCommand,
  type PromptCommandSpec,
} from "./prompt-commands.js";

export interface CommandRouterOptions {
  readonly appRoot?: string;
  readonly store: SessionStore;
  readonly renderer: AgentTUIRenderer;
  readonly lifecycle?: CommandLifecycle;
  readonly promptCommandHandler?: PromptCommandHandler;
  readonly availablePromptCommands: readonly PromptCommandSpec[];
  readonly withExclusiveTerminal?: <T>(task: () => Promise<T>) => Promise<T>;
  readonly inspectApplication: typeof inspectApplication;
  readonly formatTransportError: (error: unknown) => string;
  readonly isStopped: () => boolean;
  readonly isStartupActive: () => boolean;
  readonly serverBootFailed: () => { readonly failed: boolean; readonly error: unknown };
  readonly cancelTurn: () => void;
  readonly clearRunnerState: () => void;
  readonly applyCommandEffect: (effect: PromptCommandOutcome["effect"]) => Promise<void>;
  readonly refreshHeaderFromRemoteConnection: () => void;
}

export class CommandRouter {
  readonly #options: CommandRouterOptions;

  constructor(options: CommandRouterOptions) {
    this.#options = options;
  }

  finishCommand(outcome: CommandPresentation): void {
    const { renderer } = this.#options;
    if (renderer.finishCommand !== undefined) {
      renderer.finishCommand(outcome);
      return;
    }
    if (outcome.kind === "result") {
      const notice = [outcome.summary, outcome.message].filter(Boolean).join("\n");
      if (notice !== "") renderer.renderNotice?.(notice);
    }
  }

  async run(
    command: PromptCommand,
    title: string,
  ): Promise<"exit" | { draft: string } | undefined> {
    const { store, renderer, lifecycle, availablePromptCommands } = this.#options;
    switch (command.type) {
      case "exit":
        this.finishCommand({ kind: "dismiss" });
        lifecycle?.requestStop();
        return "exit";
      case "agents":
        this.finishCommand({ kind: "dismiss" });
        renderer.openAgentSwitcher?.();
        return;
      case "cancel": {
        const working = activeTurn(store.snapshot.view) !== undefined;
        if (working) this.#options.cancelTurn();
        this.finishCommand({
          kind: "result",
          summary: working ? "Cancellation requested" : "No active turn to cancel",
        });
        return;
      }
      case "new":
        await this.#resetSession();
        return;
      case "compact":
        await this.#runSessionCommand({
          absent: "No active session to compact",
          accepted: "Compaction requested",
          failed: "Couldn't compact the session",
          invoke: () => store.compact(),
        });
        return;
      case "clear":
        await this.#runSessionCommand({
          absent: "No active session to clear",
          accepted: "Session context cleared",
          failed: "Couldn't clear the session",
          invoke: () => store.clear(),
        });
        return;
      case "help": {
        if (renderer.choosePromptCommand === undefined) {
          this.finishCommand({
            kind: "result",
            message: formatPromptCommandHelp(availablePromptCommands),
          });
          return;
        }
        const selected = await renderer.choosePromptCommand(availablePromptCommands);
        return selected === undefined ? undefined : { draft: selected };
      }
      case "info":
        await this.#showApplicationInfo();
        return;
      case "loglevel": {
        const outcome = this.#applyLogLevelCommand(command.argument);
        const error =
          outcome.startsWith("/loglevel is not available") ||
          outcome.startsWith("Unknown log level");
        this.finishCommand(
          error ? { kind: "result", message: outcome } : { kind: "result", summary: outcome },
        );
        return;
      }
      case "traces":
        await this.#openTraceViewer(command.argument);
        return;
      case "extension":
        await this.executeExtension(command, title, { trigger: "command" });
        return;
    }
  }

  async settleOutcome(outcome: PromptCommandOutcome): Promise<PromptCommandOutcome> {
    if (outcome.effect === undefined) return outcome;
    const { renderer } = this.#options;
    const refreshTimer =
      outcome.effect.kind === "model-access-changed" && outcome.effect.reload
        ? setTimeout(() => {
            if (this.#options.isStartupActive()) renderer.setStartupPhase?.("updating");
            renderer.setupFlow?.setStatus("Loading selected model…");
          }, 150)
        : undefined;
    try {
      await this.#options.applyCommandEffect(outcome.effect);
      const { effect: _effect, ...settled } = outcome;
      return settled;
    } catch {
      return {
        failed: true,
        message:
          "Settings were saved, but the agent could not reload. Retry the command or restart eve dev.",
      };
    } finally {
      clearTimeout(refreshTimer);
    }
  }

  async executeExtension(
    command: Extract<PromptCommand, { type: "extension" }>,
    title: string,
    input: {
      readonly trigger: "startup" | "command";
      readonly initialModelStep?: "provider";
    },
  ): Promise<PromptCommandOutcome | undefined> {
    if (this.#options.isStopped()) return undefined;
    const boot = this.#options.serverBootFailed();
    if (boot.failed) {
      const outcome: PromptCommandOutcome = {
        failed: true,
        message: this.#options.formatTransportError(boot.error),
      };
      if (input.trigger !== "startup") {
        this.finishCommand({ kind: "result", message: outcome.message });
      }
      return outcome;
    }
    const pendingOutcome = await this.#handleExtension(command, { ...input, title });
    const outcome =
      pendingOutcome === undefined ? undefined : await this.settleOutcome(pendingOutcome);
    if (input.trigger !== "startup") {
      if (outcome === undefined) this.finishCommand({ kind: "result" });
      else {
        this.finishCommand({ kind: "result", message: outcome.message, summary: outcome.summary });
      }
    }
    this.#options.refreshHeaderFromRemoteConnection();
    return outcome;
  }

  async #handleExtension(
    command: Extract<PromptCommand, { type: "extension" }>,
    input: Pick<PromptCommandHandlerContext, "initialModelStep" | "title">,
  ): Promise<PromptCommandOutcome | undefined> {
    const handler = this.#options.promptCommandHandler;
    if (handler === undefined) {
      return { message: `/${command.name} is not available in this session.` };
    }
    const context: PromptCommandHandlerContext = {
      ...input,
      renderer: this.#options.renderer,
      settleOutcome: (outcome) => this.settleOutcome(outcome),
      withExclusiveTerminal: this.#options.withExclusiveTerminal,
    };
    return await handler.handle(command, context);
  }

  async #runSessionCommand(input: {
    readonly absent: string;
    readonly accepted: string;
    readonly failed: string;
    readonly invoke: () => Promise<Delivery>;
  }): Promise<void> {
    const { store, appRoot } = this.#options;
    if (store.snapshot.session === undefined) {
      this.finishCommand({ kind: "result", summary: input.absent });
      return;
    }
    try {
      const result = await (await input.invoke()).result();
      if (result.status !== "completed") throw new Error(`The command settled ${result.status}.`);
      this.finishCommand({ kind: "result", summary: input.accepted });
    } catch (error) {
      const stranded = formatStrandedSessionNotice(error, {
        localServer: appRoot !== undefined,
        sessionId: store.snapshot.session?.sessionId,
      });
      this.finishCommand({
        kind: "result",
        message: stranded ?? toErrorMessage(error),
        summary: input.failed,
      });
    }
  }

  async #resetSession(): Promise<void> {
    const { store, renderer } = this.#options;
    try {
      if (store.snapshot.session !== undefined && session(store.snapshot.view).status !== "ended") {
        try {
          await (await store.end()).result();
        } catch (error) {
          if (!SessionNotActiveError.is(error) || error.retryable) throw error;
        }
      }
      store.newSession();
    } catch (error) {
      this.finishCommand({
        kind: "result",
        message: `Couldn't end the session: ${toErrorMessage(error)}`,
      });
      return;
    }
    this.#options.clearRunnerState();
    renderer.reset?.();
    this.finishCommand({ kind: "dismiss" });
  }

  async #openTraceViewer(argument: string): Promise<void> {
    const { appRoot, renderer, store } = this.#options;
    if (appRoot === undefined || renderer.traceViewer === undefined) {
      this.finishCommand({
        kind: "result",
        message: "/traces is only available in local dev sessions.",
      });
      return;
    }
    try {
      await renderer.traceViewer.open({
        appRoot,
        sessionId: store.snapshot.session?.sessionId,
        reference: argument === "" ? undefined : argument,
      });
    } catch (error) {
      if (isInterruptedError(error)) return;
      throw error;
    } finally {
      this.finishCommand({ kind: "dismiss" });
    }
  }

  async #showApplicationInfo(): Promise<void> {
    const { appRoot, renderer } = this.#options;
    if (appRoot === undefined) {
      this.finishCommand({
        kind: "result",
        message: "/info is only available in local dev sessions.",
      });
      return;
    }
    try {
      const info = renderApplicationInfo(await this.#options.inspectApplication(appRoot));
      if (renderer.showInfoPanel !== undefined) await renderer.showInfoPanel(info);
      else this.finishCommand({ kind: "result", message: info });
    } catch (error) {
      this.finishCommand({
        kind: "result",
        message: `Couldn't inspect the application: ${toErrorMessage(error)}`,
      });
    }
  }

  #applyLogLevelCommand(argument: string): string {
    const { renderer } = this.#options;
    if (renderer.logDisplayMode === undefined || renderer.setLogDisplayMode === undefined) {
      return "/loglevel is not available in this session.";
    }
    if (argument === "") {
      return `Logs: ${renderer.logDisplayMode()}. Use /loglevel none|error|warn|debug|all — logs stay buffered, so switching also hides or restores past lines.`;
    }
    const mode = parseLogDisplayMode(argument);
    if (mode === undefined) {
      return `Unknown log level "${argument}". Use none, error, warn, debug, or all.`;
    }
    if (mode === renderer.logDisplayMode()) {
      return `Logs already set to ${mode}.`;
    }
    renderer.setLogDisplayMode(mode);
    switch (mode) {
      case "none":
        return "Logs hidden. Output stays buffered — /loglevel all restores it.";
      case "error":
        return "Showing errors.";
      case "warn":
        return "Showing warnings and errors.";
      case "debug":
        return "Showing all severity-tagged logs.";
      case "all":
        return "Showing all logs.";
    }
  }
}
