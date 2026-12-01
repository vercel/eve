import type { SessionAuthContext } from "#channel/types.js";
import type { ToolModelOutput } from "#tools/model-output.js";
import type { ErrorInfo } from "#protocol/session-events/envelope.js";

export const TOOL_SESSION_KEY_MAX_LENGTH = 512;

/** Options for one {@link InvokeToolFn} call. */
export interface InvokeToolOptions {
  /** Caller authenticated for this request (`ctx.session.auth.current`). */
  readonly auth: SessionAuthContext;
  /** Session initiator (`ctx.session.auth.initiator`). Defaults to `auth`. */
  readonly initiator?: SessionAuthContext;
  /** Verified forwarder that asserted `auth`, when forwarded. */
  readonly forwardedBy?: SessionAuthContext;
  /** Optional 1–512 character tool-session key shared by calls from the same caller. */
  readonly key?: string;
  readonly signal?: AbortSignal;
}

/** Outcome of one {@link InvokeToolFn} call. */
export type InvokeToolResult =
  | {
      readonly outcome: "completed";
      readonly output: unknown;
      readonly modelOutput: ToolModelOutput;
    }
  | { readonly outcome: "failed"; readonly error: ErrorInfo }
  | {
      readonly outcome: "rejected";
      /** `approval-required`, `sign-in-required`, or the reason a policy refused the call. */
      readonly reason: string;
      readonly connections?: readonly string[];
      readonly cause?: { readonly policy: string };
    };

/** Runs one of the agent's tools outside a conversation. */
export type InvokeToolFn = (
  name: string,
  input: unknown,
  options: InvokeToolOptions,
) => Promise<InvokeToolResult>;
