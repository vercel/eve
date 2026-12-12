import type {
  MultiSelectOptions,
  Prompter,
  PrompterValue,
  SingleSelectOptions,
} from "./prompter.js";

const DEFAULT_HEADLESS_HINT =
  "Pass the answer with `--answer <key=value>` (or rerun interactively in a terminal) and retry.";

export class HeadlessPromptError extends Error {
  readonly promptMessage: string;

  constructor(promptMessage: string, hint: string = DEFAULT_HEADLESS_HINT) {
    super(
      `Non-interactive run needs every decision up front, but the flow tried to ask: "${promptMessage}". ${hint}`,
    );
    this.name = "HeadlessPromptError";
    this.promptMessage = promptMessage;
  }
}

export type HeadlessLogSink = (text: string) => void;

export interface CreateHeadlessPrompterOptions {
  readonly hint?: string;
}

export function createHeadlessPrompter(
  sink: HeadlessLogSink,
  options: CreateHeadlessPrompterOptions = {},
): Prompter {
  const fail = (message: string): never => {
    throw new HeadlessPromptError(message, options.hint);
  };
  function select<T extends PrompterValue>(opts: SingleSelectOptions<T>): Promise<T>;
  function select<T extends PrompterValue>(opts: MultiSelectOptions<T>): Promise<T[]>;
  async function select<T extends PrompterValue>(
    opts: SingleSelectOptions<T> | MultiSelectOptions<T>,
  ): Promise<T | T[]> {
    return fail(opts.message);
  }

  return {
    text: async (opts) => fail(opts.message),
    password: async (opts) => fail(opts.message),
    select,
    note: (message) => sink(message),
    intro: (title, subtitle) => sink(subtitle ? `${title}: ${subtitle}` : title),
    outro: (message) => sink(message),
    log: {
      message: (text) => sink(text),
      info: (text) => sink(text),
      success: (text) => sink(text),
      warning: (text) => sink(text),
      error: (text) => sink(text),
      commandOutput: (text) => sink(text),
    },
  };
}
