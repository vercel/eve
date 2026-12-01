import type { ProcessOutputHandler } from "../primitives/process-output.js";
import type { ChannelKind } from "../scaffold/update/channels.js";

export interface ConnectionSelectOption {
  value: string;
  label: string;
  hint?: string;
  disabled?: boolean;
  disabledReason?: string;
}

export type DisabledChannelReasons = Readonly<Partial<Record<ChannelKind, string>>>;

export interface ChannelSetupAction {
  value: string;
  label: string;
}

export interface ChannelSetupChoiceOptions {
  status: string;
  context: string;
  actions: readonly ChannelSetupAction[];
}

export interface ChannelSetupChoice {
  choice: Promise<string | undefined>;
  close(): void;
}

export type ChannelSetupAwaitChoice = (options: ChannelSetupChoiceOptions) => ChannelSetupChoice;

export interface PromptCommandLog {
  commandOutput(text: string): void;
}

export interface ChannelSetupLog extends PromptCommandLog {
  message(text: string): void;
  info(text: string): void;
  success(text: string): void;
  warning(text: string): void;
  error(text: string): void;
  spinner?(message: string): { stop(): void };
}

export function createPromptCommandOutput(log: PromptCommandLog): ProcessOutputHandler {
  return ({ text }) => log.commandOutput(text);
}

export async function withPhase<T>(
  log: ChannelSetupLog,
  message: string,
  task: () => Promise<T>,
): Promise<T> {
  const spinner = log.spinner?.(message);
  if (!spinner) log.message(message);
  try {
    return await task();
  } finally {
    spinner?.stop();
  }
}

export { runSelectComponent, SelectComponent, type SelectGuard } from "./select-component.js";
export { createSelectOptionCodec, type SelectOptionCodec } from "./select-option-codec.js";
export {
  CORNER,
  RAIL,
  bulletFor,
  cornerFor,
  formatPromptCancellation,
  formatPromptHeader,
  formatPromptOpener,
  formatPromptOutro,
  formatPromptSubmission,
  formatRailLine,
  railFor,
  renderMultiselectPrompt,
  renderSearchableSelect,
  renderSelectPrompt,
  type PromptColors,
  type PromptOption,
  type PromptState,
  type PromptValue,
} from "./prompt-ui.js";
export { createRailLog, type RailLog, type RailLogOptions, type RailSpinner } from "./rail-log.js";
export { whimsyFor, WHIMSY_POOLS, type WhimsyTask } from "./whimsy.js";
