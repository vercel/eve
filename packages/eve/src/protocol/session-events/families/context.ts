import { z } from "#compiled/zod/index.js";

import { cause, conforming, envelopeOf, errorInfo, id, known } from "../common.js";
import type { Cause, Envelope, ErrorInfo } from "../envelope.js";

/** A context change's kind. Open: `compaction` and `clear` today. */
export type ContextKind = "compaction" | "clear" | (string & {});

/** The payload of `context.started`: a context change, such as a compaction or clear, begins. */
export interface ContextStartedData {
  readonly changeId: string;
  readonly kind: ContextKind;
  /** The turn a threshold compaction ran in. */
  readonly turnId?: string;
  /** The control delivery for a manual change. */
  readonly cause?: Cause;
  /** What started a threshold compaction. */
  readonly trigger?: { readonly inputTokens: number };
  /** The compaction strategy that runs, by name: `"default"` for eve's built-in one. Absent on a clear. */
  readonly strategy?: string;
}

/** How a context change ended, as recorded on `context.settled`. */
export type ContextOutcome = "completed" | "failed" | "cancelled" | "interrupted";

/** The payload of `context.settled`: a context change ends, with its outcome and its effect on the conversation. */
export interface ContextSettledData {
  readonly changeId: string;
  readonly kind: ContextKind;
  readonly outcome: ContextOutcome;
  /**
   * The change's effect on the conversation: `null` empties it until the next turn, a turn
   * selects that turn. Absent when the conversation is unchanged, as for a compaction.
   */
  readonly selects?: null | { readonly turnId: string };
  readonly error?: ErrorInfo;
}

/** The fact that introduces a context change. */
export type ContextStarted = Envelope<"context.started", ContextStartedData>;
/** The terminal fact of a context change. */
export type ContextSettled = Envelope<"context.settled", ContextSettledData>;
/** Any fact in the `context` family. */
export type ContextFact = ContextStarted | ContextSettled;

export const contextSchemas = {
  "context.settled": envelopeOf(
    "context.settled",
    conforming<ContextSettledData>()(
      z.object({
        changeId: id,
        error: errorInfo.optional(),
        kind: z.string(),
        outcome: known<ContextOutcome>(),
        selects: z.object({ turnId: id }).nullable().optional(),
      }),
    ),
  ),
  "context.started": envelopeOf(
    "context.started",
    conforming<ContextStartedData>()(
      z.object({
        cause: cause.optional(),
        changeId: id,
        kind: z.string(),
        strategy: z.string().min(1).optional(),
        trigger: z.object({ inputTokens: z.number().int().nonnegative() }).optional(),
        turnId: id.optional(),
      }),
    ),
  ),
};
