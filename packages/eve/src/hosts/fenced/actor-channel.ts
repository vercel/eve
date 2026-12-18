import type { Logger } from "#context/logging.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import type { Progress } from "#protocol/session-events/facts.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import type { ChannelBindingRecord, SessionRecord } from "./session-record.js";

export interface ActorChannelProgressInput {
  readonly drive: object;
  readonly sessionId: string;
  readonly binding: ChannelBindingRecord;
  readonly event: Progress;
  readonly view: SessionView;
  readonly nextLineSeq: number;
}

export interface ActorChannelDispatchInput {
  readonly drive: object;
  readonly sessionId: string;
  readonly binding: ChannelBindingRecord;
  readonly items: readonly ChannelBatchItem[];
  readonly throughSeq: number;
  readonly beforeView: SessionView;
  readonly sliceEnd: boolean;
  readonly ended: boolean;
}

export interface ActorChannelHost {
  recover(
    input: Pick<ActorChannelDispatchInput, "drive" | "sessionId" | "binding" | "ended"> & {
      readonly nextLineSeq: number;
      readonly filteredSkips?: boolean;
      readonly readLines: AsyncIterable<{ readonly seq: number; readonly line: StoredLine }>;
    },
  ): Promise<ChannelBindingRecord>;
  dispatchProgress(input: ActorChannelProgressInput): Promise<void>;
  dispatchCommitted(input: ActorChannelDispatchInput): Promise<ChannelBindingRecord>;
  preserveTurnAuth?(
    binding: ChannelBindingRecord,
    auth: SessionAuthContext | null,
    previousAuth: SessionAuthContext | null | undefined,
  ): SessionAuthContext | null | undefined;
}

export type ChannelBatchItem =
  | { readonly kind: "line"; readonly seq: number; readonly line: StoredLine }
  | { readonly kind: "progress"; readonly event: Progress; readonly nextLineSeq: number };

export function requireChannelHost(
  channelHost: ActorChannelHost | undefined,
  sessionId: string,
): ActorChannelHost {
  if (channelHost === undefined) {
    throw new Error(`Session "${sessionId}" requires a channel host.`);
  }
  return channelHost;
}

export function activeChannelKeyOf(
  record: Pick<SessionRecord, "channel">,
  takenChannelKey?: string,
): string | undefined {
  return record.channel !== undefined && record.channel.retired !== true
    ? record.channel.channelKey
    : takenChannelKey;
}

export function dispatchChannelProgress(
  channelHost: ActorChannelHost | undefined,
  log: Logger,
  input: {
    readonly drive: object;
    readonly sessionId: string;
    readonly record: Pick<SessionRecord, "channel" | "nextLineSeq" | "state">;
    readonly event: Progress;
    readonly nextLineSeq?: number;
  },
): Promise<void> | void {
  const binding = input.record.channel;
  if (binding === undefined || binding.retired === true) return;
  const host = requireChannelHost(channelHost, input.sessionId);
  return host
    .dispatchProgress({
      binding,
      drive: input.drive,
      event: input.event,
      nextLineSeq: input.nextLineSeq ?? input.record.nextLineSeq ?? 0,
      sessionId: input.sessionId,
      view: storedProjection(input.record.state).view,
    })
    .catch((error: unknown) =>
      log.warn("channel progress handler failed", { error, sessionId: input.sessionId }),
    );
}
