import type { ModelMessage } from "ai";

import type { Logger } from "#context/logging.js";
import type { CoreSnapshot } from "#execution/core/core-step.js";
import { runningStepCheckpoint } from "#execution/tool-port/call-executor.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { Commit, SessionPublication } from "#harness/types.js";
import type { Progress } from "#protocol/session-events/facts.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { FencedActorConfig } from "./fenced-actor.js";
import type { SessionRecord } from "./session-record.js";

type Publication = { readonly messages?: readonly ModelMessage[] } & (
  | { readonly publication: Commit; readonly at: number; readonly progress: false }
  | { readonly publication: Progress; readonly progress: true }
);

export function createActorPublisher({
  sessionId,
  now,
  onEvent,
  log,
  openOnModelStart,
  progress,
}: {
  readonly sessionId: string;
  readonly now: () => number;
  readonly onEvent: FencedActorConfig["onEvent"];
  readonly log: Logger;
  readonly openOnModelStart?: boolean;
  readonly progress?: {
    readonly bufferAll?: boolean;
    readonly kind: "ephemeral" | "stored";
    emit(event: Progress): Promise<void> | void;
  };
}) {
  let buffered: Publication[] = [];
  let pending = 0;
  let hasFacts = false;
  let opening: ReturnType<typeof setTimeout> | undefined;

  const observe = async (entry: Publication, before?: { readonly beforeView: SessionView }) => {
    try {
      await onEvent?.(sessionId, entry.publication, entry.messages, before);
    } catch (error) {
      log.warn("a session observer failed", { error, sessionId });
    }
  };
  const preview = async (entry: Publication) => {
    if (entry.progress) await progress?.emit(entry.publication);
    return observe(entry);
  };
  const canOpen = () => hasFacts || (progress?.bufferAll === true && buffered.length > 0);
  const openSoon = () => {
    if (opening !== undefined || !canOpen()) return;
    const open = runningStepCheckpoint();
    if (open === undefined) return;
    opening = setTimeout(() => {
      opening = undefined;
      if (!canOpen() || (!progress?.bufferAll && !openOnModelStart && !buffered.at(-1)?.progress)) {
        return;
      }
      open().catch((error) => log.warn("an opening checkpoint failed", { error, sessionId }));
    }, 0);
  };

  return {
    closeOpening() {
      clearTimeout(opening);
      opening = undefined;
    },
    publish(publication: SessionPublication, messages?: readonly ModelMessage[]) {
      if (!("type" in publication)) {
        hasFacts = true;
        buffered.push({ publication, messages, at: now(), progress: false });
        if (openOnModelStart && publication.some((fact) => fact.type === "model.started")) {
          openSoon();
        }
        return;
      }
      const entry = { publication, messages, progress: true } as const;
      if (progress && (progress.bufferAll || buffered.length > 0 || pending > 0)) {
        buffered.push(entry);
        openSoon();
      } else {
        return preview(entry);
      }
    },
    take() {
      const batch = buffered;
      buffered = [];
      hasFacts = false;
      pending++;
      return batch;
    },
    async committed(
      batch: readonly Publication[],
      previous: SessionRecord,
      snapshot: CoreSnapshot,
    ) {
      try {
        if (onEvent !== undefined && batch.length > 0) {
          const before = { beforeView: storedProjection(previous.state).view };
          for (const entry of batch) {
            await observe(
              entry,
              entry.progress && progress?.kind === "ephemeral" ? undefined : before,
            );
          }
        }
        while (!progress?.bufferAll && pending === 1 && !hasFacts && buffered.length > 0) {
          const late = buffered;
          buffered = [];
          for (const entry of late) await preview(entry);
        }
      } finally {
        pending--;
      }
      const facts = batch.flatMap((entry) => (entry.progress ? [] : entry.publication));
      await snapshot.react(facts).catch((error: unknown) => {
        log.warn("the harness event handlers failed", { error, sessionId });
      });
    },
  };
}
