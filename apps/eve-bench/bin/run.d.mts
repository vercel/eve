import type { CompactionOptions } from "../src/core/harness.ts";

export function parseRunArgs(argv: readonly string[]): {
  readonly options: { readonly compaction?: CompactionOptions };
  readonly rest: readonly string[];
  readonly problems: readonly string[];
};
