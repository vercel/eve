import { fact } from "#harness/facts.js";
import type { Commit } from "#harness/types.js";
import type { FactOf } from "#protocol/session-events/facts.js";
import { commitOf } from "./commit.js";

export function completeParts(
  parts: readonly FactOf<"content.completed">["data"][],
  scope?: { readonly turnId: string },
): Commit {
  return commitOf(
    parts.map((part) =>
      scope === undefined
        ? fact("content.completed", part)
        : { ...fact("content.completed", part), scope },
    ),
  );
}
