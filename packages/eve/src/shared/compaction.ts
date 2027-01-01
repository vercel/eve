export const DEFAULT_COMPACTION_THRESHOLD = 0.9;

/** Error thrown when history still overflows the context window after compaction. */
export class CompactionOverflowError extends Error {
  override readonly name = "CompactionOverflowError";

  constructor(options: { readonly cause: unknown }) {
    super("The compaction request is longer than the model's context window.", options);
  }
}
