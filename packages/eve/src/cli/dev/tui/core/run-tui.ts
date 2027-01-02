import type { AgentInfoResult, Client } from "#client/index.js";
import type { SessionStore } from "#client/session-store.js";
import type { SessionHandle } from "#shared/session.js";

import type { TerminalInput, TerminalOutput } from "../contracts.js";
import { EveTUIRunner, type EveTUIRunnerOptions } from "../runner.js";
import type { SubagentDisplayMode, TerminalPartDisplayMode } from "../types.js";
import { defaultTui } from "./default-layers.js";
import type { TuiContext, TuiDefinition } from "./define-tui.js";

export interface RunTuiOptions {
  readonly tui?: TuiDefinition;
  readonly client?: Client;
  readonly store?: SessionStore;
  readonly session?: SessionHandle;
  readonly createSession?: () => Promise<SessionHandle>;
  readonly initialSessionId?: string;
  readonly name?: string;
  readonly serverUrl?: string;
  readonly agentInfo?: AgentInfoResult;
  readonly input?: {
    isTTY?: boolean;
    on(event: "data", listener: (chunk: Buffer) => void): unknown;
    off(event: "data", listener: (chunk: Buffer) => void): unknown;
    resume(): unknown;
    pause(): unknown;
    setRawMode?: (mode: boolean) => unknown;
  };
  readonly output?: {
    isTTY?: boolean;
    columns?: number;
    rows?: number;
    write(
      chunk: string | Uint8Array,
      encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
      callback?: (error?: Error | null) => void,
    ): boolean;
    on(event: "resize", listener: () => void): unknown;
    off(event: "resize", listener: () => void): unknown;
  };
  readonly color?: boolean;
  readonly unicode?: boolean;
  readonly renderMarkdown?: boolean;
  readonly tools?: TerminalPartDisplayMode;
  readonly reasoning?: TerminalPartDisplayMode;
  readonly subagents?: SubagentDisplayMode;
  readonly connectionAuth?: TerminalPartDisplayMode;
  readonly initialDraft?: string;
  readonly signal?: AbortSignal;
}

export class TuiRuntime {
  readonly #runner: EveTUIRunner;
  readonly #signal?: AbortSignal;
  #abortListener?: () => void;

  constructor(options: RunTuiOptions = {}) {
    this.#signal = options.signal;
    const runnerOptions: EveTUIRunnerOptions = {
      tui: options.tui ?? defaultTui,
      ...(options.client !== undefined && { client: options.client }),
      ...(options.store !== undefined && { store: options.store }),
      ...(options.session !== undefined && { session: options.session }),
      ...(options.createSession !== undefined && { createSession: options.createSession }),
      ...(options.initialSessionId !== undefined && {
        initialSessionId: options.initialSessionId,
      }),
      ...(options.name !== undefined && { name: options.name }),
      ...(options.serverUrl !== undefined && { serverUrl: options.serverUrl }),
      ...(options.agentInfo !== undefined && {
        readAgentInfo: async () => options.agentInfo,
      }),
      ...(options.input !== undefined && { userInput: options.input as TerminalInput }),
      ...(options.output !== undefined && { screen: options.output as TerminalOutput }),
      ...(options.color !== undefined && { color: options.color }),
      ...(options.unicode !== undefined && { unicode: options.unicode }),
      ...(options.renderMarkdown !== undefined && { renderMarkdown: options.renderMarkdown }),
      ...(options.tools !== undefined && { tools: options.tools }),
      ...(options.reasoning !== undefined && { reasoning: options.reasoning }),
      ...(options.subagents !== undefined && { subagents: options.subagents }),
      ...(options.connectionAuth !== undefined && { connectionAuth: options.connectionAuth }),
      ...(options.initialDraft !== undefined && { initialInput: options.initialDraft }),
    };
    this.#runner = new EveTUIRunner(runnerOptions);
  }

  get store(): SessionStore {
    return this.#runner.store;
  }

  get context(): TuiContext {
    return this.#runner.context!;
  }

  requestRender(): void {
    this.#runner.context?.requestRender();
  }

  async run(): Promise<void> {
    if (this.#signal !== undefined) {
      if (this.#signal.aborted) return;
      this.#abortListener = () => this.stop();
      this.#signal.addEventListener("abort", this.#abortListener, { once: true });
    }
    try {
      await this.#runner.run();
    } finally {
      if (this.#signal !== undefined && this.#abortListener !== undefined) {
        this.#signal.removeEventListener("abort", this.#abortListener);
        this.#abortListener = undefined;
      }
    }
  }

  stop(): void {
    this.#runner.stop();
  }
}

export async function runTui(options: RunTuiOptions = {}): Promise<void> {
  const runtime = new TuiRuntime(options);
  await runtime.run();
}
