/**
 * What a scope function returns: a scope string, a tuple of strings, or `null` to turn the slot
 * off.
 */
export type MemoryScopeResolverResult = string | readonly string[] | null;

/**
 * A memory slot's resolved scope. Partition every provider read and write by `key`, an opaque
 * digest of `namespace` and `value`.
 */
export interface MemoryScope {
  readonly key: string;
  readonly namespace: string;
  readonly value: string | readonly string[];
}

/**
 * A message a provider recalls into model context. A stable `id` lets later recalls update the
 * same record according to the memory definition's `supersede` option.
 */
export interface MemoryRecallMessage {
  readonly content: string;
  readonly id?: string;
}

/**
 * What a recall handler returns: messages to add to model context, or `null` or `undefined` to add
 * nothing.
 */
export type MemoryRecallResult =
  | { readonly messages: readonly MemoryRecallMessage[] }
  | null
  | undefined;
