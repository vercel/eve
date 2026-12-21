import type { SandboxSession } from "#shared/sandbox-session.js";

/**
 * eve-owned shape for the model-facing tool result produced by
 * `toModelOutput`. Structurally compatible with the AI SDK's
 * `ToolResultOutput` so the harness can forward it without conversion.
 *
 * The `content` variant carries an ordered list of
 * {@link ToolModelOutputPart} entries, letting a tool hand the model
 * text alongside inline files (e.g. a screenshot as vision input).
 * The `error-text` variant shows the model a failure, such as a command
 * that exited non-zero, while the call itself still completes.
 */
export type ToolModelOutput =
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "error-text"; readonly value: string }
  | { readonly type: "json"; readonly value: unknown }
  | { readonly type: "content"; readonly value: readonly ToolModelOutputPart[] };

/**
 * One part of a `content` {@link ToolModelOutput}. Mirrors the AI SDK's
 * `ToolResultOutput` content parts narrowed to the JSON-safe subset:
 * file data is the SDK's tagged `FileData` union restricted to a base64
 * `{ type: "data" }` payload or an `https:` `{ type: "url" }` string, so
 * persisted tool results survive the durable JSON boundary. Use the
 * `toolOutputPart` builders from `eve/tools` to construct parts without
 * hand-writing the nesting.
 */
export type ToolModelOutputPart =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "file";
      /**
       * Tagged file data: a base64 payload, or an `https:` URL the
       * provider fetches itself. A URL must stay readable for the whole
       * session because every later model call sends it again.
       */
      readonly data:
        | { readonly type: "data"; readonly data: string }
        | { readonly type: "url"; readonly url: string };
      /** IANA media type, e.g. `image/png`. */
      readonly mediaType: string;
      readonly filename?: string;
    };

/**
 * What `toModelOutput` receives beside the tool's output. Every tool call
 * passes it, so a one-argument `toModelOutput` keeps working.
 */
export interface ToolModelOutputContext {
  /** Id of the tool call whose result is being projected. */
  readonly callId: string;
  /** Name the model calls the tool by. */
  readonly toolName: string;
  /**
   * The session's sandbox, started on first use, or `undefined` when the
   * agent has no sandbox or the call's sandbox ends with the call (a tool
   * invoked without a tool-session key). Unlike `ctx.getSandbox()` in `execute`, it never
   * throws for a missing sandbox.
   */
  getSandbox(): Promise<SandboxSession | undefined>;
  /**
   * The projection eve applies when a tool sets no `toModelOutput`: a string
   * as text and any other value as JSON. A connection tool's default also
   * turns MCP content blocks into text and file parts.
   */
  defaultModelOutput(output: unknown): ToolModelOutput;
}

export const WARN_ONCE = Symbol.for("eve.toolModelOutput.warnOnce");

export interface WarnOnceContext {
  readonly [WARN_ONCE]: (id: string, message: string, fields?: Record<string, unknown>) => void;
}

export const CALL_SANDBOX = Symbol.for("eve.toolModelOutput.callSandbox");

export interface CallSandboxContext {
  readonly [CALL_SANDBOX]?: () => Promise<SandboxSession | undefined>;
}

export const HAS_TOOL = Symbol.for("eve.toolModelOutput.hasTool");

export interface HasToolContext {
  readonly [HAS_TOOL]?: (name: string) => boolean;
}

export function getCallSandbox(
  context: ToolModelOutputContext,
): Promise<SandboxSession | undefined> {
  const reader = (context as ToolModelOutputContext & CallSandboxContext)[CALL_SANDBOX];
  return reader === undefined ? context.getSandbox() : reader();
}

export function defaultToolModelOutput(output: unknown): ToolModelOutput {
  return typeof output === "string"
    ? { type: "text", value: output }
    : { type: "json", value: output ?? null };
}
