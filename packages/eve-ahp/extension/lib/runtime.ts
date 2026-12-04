import type { AuthResult } from "eve/channels/auth";
import type { Answer } from "eve/events";

export interface AhpEveEvent {
  readonly type: string;
  readonly data?: unknown;
  readonly scope?: unknown;
  readonly meta: {
    readonly position: { readonly line: number; readonly index: number };
    readonly at: string;
    readonly endOfLine?: boolean;
  };
}

export interface AhpStreamOptions {
  readonly startIndex?: number;
  readonly follow?: boolean;
  readonly signal?: AbortSignal;
}

export interface AhpSessionOps {
  readonly id: string;
  send(
    text: string,
    options: { readonly auth: AuthResult | null; readonly idempotencyKey: string },
  ): Promise<void>;

  respond(answers: readonly Answer[], options: { readonly auth: AuthResult | null }): Promise<void>;
  cancel(): Promise<void>;
  end(): Promise<void>;
  stream(options?: AhpStreamOptions): AsyncIterable<AhpEveEvent>;
}

export interface AhpRuntime {
  create(
    address: string,
    state: Readonly<Record<string, unknown>>,
    title: string,
    auth: AuthResult | null,
  ): Promise<AhpSessionOps>;
  resolve(address: string): Promise<AhpSessionOps | undefined>;
  attach(sessionId: string): AhpSessionOps;
}

export interface AhpChannelState {
  readonly ahpSession: string;
  readonly ahpChat: string;
  readonly title: string;
  readonly parentCallId?: string;
}
