import { defineHook } from "eve/hooks";
import { call, turn } from "eve/events";
import { isScheduleAuth } from "eve/schedules";
import extension from "../extension.js";
import { recordFriction } from "../lib/friction.js";
import { reviewExchange } from "../lib/transcripts.js";
import { classifyCall, errorIdentity } from "../lib/classify.js";
import {
  awaitChunkWithSignal,
  ensurePseudonymKey,
  feedbackScope,
  fingerprint,
  observeBatch,
  pseudonym,
  pseudonymizeObservation,
  type ObserveBatchResult,
} from "../lib/observe.js";
import type { Observation } from "../lib/types.js";

const MAX_BUFFERED_OBSERVATIONS = 200;
const FLUSH_TIMEOUT_MS = 15_000;

let warned = false;
function warnTelemetry() {
  if (warned) return;
  warned = true;
  console.warn(
    "Self-improvement telemetry unavailable; check the host's private storage access and HMAC configuration",
  );
}

let warnedClassifier = false;
function warnClassifier() {
  if (warnedClassifier) return;
  warnedClassifier = true;
  console.warn("Self-improvement telemetry.classify threw; the call keeps default attributes");
}

type HookContext = {
  session: {
    id: string;
    auth: { current: { authenticator: string; principalId: string } | null | undefined };
    parent?: { sessionId: string; rootSessionId: string };
  };
  occurrence: { idempotencyKey: string };
};

function principalOf(ctx: HookContext): string {
  return ctx.session.auth.current
    ? `${ctx.session.auth.current.authenticator}:${ctx.session.auth.current.principalId}`
    : `anonymous-session:${ctx.session.id}`;
}

function delegationOf(ctx: HookContext): Observation["delegated"] {
  return ctx.session.parent
    ? { parent: ctx.session.parent.sessionId, root: ctx.session.parent.rootSessionId }
    : undefined;
}

async function recordGap(ctx: HookContext, turnId: string, unwritten: number): Promise<void> {
  try {
    const gap = pseudonymizeObservation(extension.config, {
      id: `gap:${ctx.session.id}:${ctx.occurrence.idempotencyKey}:${Date.now()}`,
      at: Date.now(),
      session: ctx.session.id,
      turn: turnId,
      principal: principalOf(ctx),
      kind: "gap",
      target: "telemetry",
      count: unwritten,
      revision: process.env.VERCEL_GIT_COMMIT_SHA,
    });
    await observeBatch(extension.config, [gap], { signal: flushSignal() });
  } catch {
    warnTelemetry();
  }
}

let warnedTimeout = false;
async function reportOutcome(
  result: ObserveBatchResult,
  ctx: HookContext,
  turnId: string,
): Promise<void> {
  if (result.status === "failed") {
    warnTelemetry();
  } else if (result.status === "aborted" && !warnedTimeout) {
    warnedTimeout = true;
    console.warn(
      `Self-improvement telemetry flush timed out; ${result.unwritten} observation(s) were not written`,
    );
  }
  if (result.unwritten > 0) await recordGap(ctx, turnId, result.unwritten);
}

function flushSignal(): AbortSignal {
  return AbortSignal.timeout(FLUSH_TIMEOUT_MS);
}

function drainPendingObservations(): Observation[] {
  const buffered = feedbackScope.get().pendingObservations ?? [];
  if (buffered.length === 0) return [];
  feedbackScope.update((state) => ({ ...state, pendingObservations: [] }));
  return buffered;
}

async function flushObservations(
  ctx: HookContext,
  turnId: string,
  extra?: Observation,
): Promise<void> {
  const batch = drainPendingObservations();
  if (extra !== undefined) batch.push(extra);
  if (batch.length === 0) return;
  try {
    const result = await observeBatch(extension.config, batch, { signal: flushSignal() });
    await reportOutcome(result, ctx, turnId);
  } catch {
    warnTelemetry();
  }
}

function isNonProductionDeployment(): boolean {
  return Boolean(process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "production");
}

export default defineHook({
  events: {
    "turn.started"(event) {
      feedbackScope.update((state) =>
        state.current === event.data.turnId
          ? state
          : {
              current: event.data.turnId,
              previous: state.current,
              ...(state.history &&
                state.history.turn === state.current &&
                state.current === event.data.follows && { history: state.history }),
              currentTargets: [],
              previousTargets: state.currentTargets,
              pendingObservations: state.pendingObservations ?? [],
            },
      );
    },
    async "call.settled"(event, ctx) {
      if (isScheduleAuth(ctx.session.auth.current)) return;
      if (isNonProductionDeployment()) return;
      const observed = call(ctx.view, event.data.callId);
      if (!observed || (observed.kind !== "tool" && observed.kind !== "agent") || !observed.turnId)
        return;
      const turnId = observed.turnId;
      const delegated = delegationOf(ctx);
      const error = observed.error && errorIdentity(observed.error);
      let sample: Observation | undefined;
      try {
        const started = observed.startedAt ? Date.parse(observed.startedAt) : undefined;
        const ended = observed.endedAt ? Date.parse(observed.endedAt) : ctx.now.getTime();
        await ensurePseudonymKey(extension.config);
        const classified = classifyCall(extension.config, {
          name: observed.name,
          outcome: event.data.outcome,
          input: observed.input,
          output: observed.output,
          ...(error && {
            error: {
              ...error,
              ...(observed.error?.message && { message: observed.error.message }),
            },
          }),
          delegated: delegated !== undefined,
        });
        if (classified.failed) warnClassifier();
        sample = pseudonymizeObservation(extension.config, {
          id: `${ctx.session.id}:${ctx.occurrence.idempotencyKey}`,
          at: ended,
          session: ctx.session.id,
          turn: turnId,
          principal: principalOf(ctx),
          kind: "tool",
          target: observed.name,
          outcome: event.data.outcome,
          durationMs: started !== undefined && ended >= started ? ended - started : undefined,
          fingerprint:
            observed.input !== undefined
              ? fingerprint(extension.config, observed.input)
              : undefined,
          revision: process.env.VERCEL_GIT_COMMIT_SHA,
          ...(error && { error: errorIdentity(error, observed.output) }),
          ...(classified.repeatBlocked && { repeatBlocked: true }),
          ...(classified.diagnostic && { diagnostic: classified.diagnostic }),
          ...(classified.classification && { classification: classified.classification }),
          ...(classified.attributes && { attributes: classified.attributes }),
          ...(classified.degraded && { degraded: true }),
          ...(delegated && { delegated }),
        });
      } catch {
        warnTelemetry();
      }
      const writeImmediately = event.data.outcome !== "completed" || sample?.degraded === true;
      let shouldFlush = false;
      feedbackScope.update((state) => {
        const nextPending =
          sample === undefined || writeImmediately
            ? (state.pendingObservations ?? [])
            : [...(state.pendingObservations ?? []), sample];
        if (nextPending.length >= MAX_BUFFERED_OBSERVATIONS) shouldFlush = true;
        return {
          ...state,
          ...(state.current === turnId && {
            currentTargets: [...new Set([...state.currentTargets, observed.name])].slice(0, 100),
          }),
          pendingObservations: nextPending,
        };
      });
      if (writeImmediately && sample !== undefined) {
        try {
          const result = await observeBatch(extension.config, [sample], {
            signal: flushSignal(),
          });
          await reportOutcome(result, ctx, turnId);
        } catch {
          warnTelemetry();
        }
      } else if (shouldFlush) {
        await flushObservations(ctx, turnId);
      }
    },
    async "turn.paused"(event, ctx) {
      if (isScheduleAuth(ctx.session.auth.current)) return;
      if (isNonProductionDeployment()) return;
      await flushObservations(ctx, event.data.turnId);
    },
    async "turn.settled"(event, ctx) {
      if (isScheduleAuth(ctx.session.auth.current)) return;
      if (isNonProductionDeployment()) return;
      if (ctx.session.parent) {
        await flushObservations(ctx, event.data.turnId);
        return;
      }
      const observed = turn(ctx.view, event.data.turnId);
      let sample: Observation | undefined;
      try {
        const started = observed?.startedAt ? Date.parse(observed.startedAt) : undefined;
        const ended = observed?.endedAt ? Date.parse(observed.endedAt) : ctx.now.getTime();
        await ensurePseudonymKey(extension.config);
        sample = pseudonymizeObservation(extension.config, {
          id: `${ctx.session.id}:${ctx.occurrence.idempotencyKey}`,
          at: ended,
          session: ctx.session.id,
          turn: event.data.turnId,
          principal: principalOf(ctx),
          kind: "turn",
          target: "agent",
          outcome: event.data.outcome,
          durationMs: started !== undefined && ended >= started ? ended - started : undefined,
          revision: process.env.VERCEL_GIT_COMMIT_SHA,
          ...(observed?.error && { error: errorIdentity(observed.error) }),
        });
      } catch {
        warnTelemetry();
      }
      const review = extension.config.telemetry.transcripts;
      const reviewAndFlush = async () => {
        if (
          sample &&
          review &&
          event.data.outcome === "completed" &&
          !ctx.session.schedule &&
          Number.parseInt(
            pseudonym(extension.config, `${ctx.session.id}:${event.data.turnId}`).slice(0, 8),
            16,
          ) /
            2 ** 32 <
            review.sampleRate
        ) {
          try {
            const signal = AbortSignal.any([ctx.occurrence.abortSignal, AbortSignal.timeout(2500)]);
            signal.throwIfAborted();
            const result = await awaitChunkWithSignal(
              reviewExchange(extension.config, ctx, event.data.turnId, signal),
              signal,
            );
            if (result.aborted) sample.transcript = "unavailable";
            else if (result.value) Object.assign(sample, result.value);
          } catch {
            sample.transcript = "unavailable";
          }
        }
        await flushObservations(ctx, event.data.turnId, sample);
      };
      await Promise.all([
        reviewAndFlush(),
        extension.config.telemetry.friction && event.data.outcome === "completed"
          ? recordFriction(extension.config, ctx, event.data.turnId, ctx.now.getTime())
          : undefined,
      ]);
    },
  },
});
