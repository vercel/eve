import type {
  DeliveryAddress,
  Durable,
  DurableEngine,
  EngineApp,
  InboxItem,
  SessionStartInput,
  SessionStatus,
  StreamLine,
} from "#execution/durable.js";
import { hookAddress } from "#execution/durable.js";
import { hostEngine } from "#execution/hosts.js";
import { canonicalAddress, sessionInbox } from "#execution/session-inbox/source.js";
import { runSession as runInternalSession } from "#execution/session/run-session.js";
import type { SessionStepCall } from "#execution/session/steps.js";
import { sessionSteps } from "#platform/engine.js";
import { getStartedApp } from "#runtime/start.js";
import { createUlid } from "#shared/ulid.js";

/** First-class adapter for custom replay engines (Temporal, Restate, Inngest, etc.). */
export interface DurableSessionEngine {
  /** Starts a durable session execution on the external engine. */
  start(sessionId: string, input: unknown): Promise<void>;
  /** Delivers an event (follow-up message or cancel signal) to a running session. */
  signal(sessionId: string, event: unknown): Promise<void>;
  /** Returns the current lifecycle status of the session, or `undefined` if unknown. */
  status(sessionId: string): Promise<SessionStatus | undefined>;
  /**
   * Optional cross-process lookup returning the session ID that owns canonical `address`, or
   * `undefined` if none. Omit for single-process hosts.
   */
  sessionFor?(address: string): Promise<string | undefined>;
  /** Reads output stream lines for `sessionId` starting at zero-based position `from`. */
  readStream(sessionId: string, from: number): AsyncIterable<StreamLine>;
}

/** Host passed to {@link runCustomEngineSession} inside a custom engine's workflow or handler. */
export interface EngineSessionHost {
  /** Executes a durable step on the host engine (for example Temporal activity or Restate `ctx.run`). */
  step<T>(name: string, run: () => Promise<T>): Promise<T>;
  /** Waits for the next delivered event, or returns `undefined` if `timeoutMs` elapses. */
  waitForEvent(timeoutMs?: number): Promise<unknown | undefined>;
  /** Returns the current epoch timestamp in milliseconds from the engine's deterministic clock. */
  now(): number;
  /** Appends one output line to the session's stream. */
  emit(line: string): Promise<void>;
}

export function createCustomEngine(adapter: DurableSessionEngine): DurableEngine<unknown> {
  return {
    start(app: EngineApp): Durable {
      const addresses = new Map<string, string>();
      const hosting = hostEngine(app);

      const lookupAddress = async (key: string): Promise<string | undefined> =>
        (await adapter.sessionFor?.(key)) ?? addresses.get(key);

      const durable: Durable = {
        async start(input) {
          const sessionId = input.sessionId ?? `session_${createUlid()}`;
          for (const address of input.addresses) {
            const key = canonicalAddress(address).key;
            const existing = await lookupAddress(key);
            if (existing !== undefined && existing !== sessionId) {
              const existingStatus = await adapter.status(existing);
              if (existingStatus !== "ended" && existingStatus !== undefined) {
                return { kind: "held", sessionId: existing };
              }
            }
          }
          for (const address of input.addresses) {
            addresses.set(canonicalAddress(address).key, sessionId);
          }
          await adapter.start(sessionId, input);
          return { kind: "started", sessionId };
        },
        async deliver(to, payload, options) {
          const sessionId = await lookupAddress(canonicalAddress(to).key);
          if (sessionId === undefined) {
            return {
              accepted: false,
              reason: "inactive",
              cause: new Error(`No session owns address "${to.key}".`),
            };
          }
          const status = await adapter.status(sessionId);
          if (status === "ended" || status === undefined) {
            return {
              accepted: false,
              reason: "inactive",
              cause: new Error(`Session "${sessionId}" is not active.`),
            };
          }
          const id = options?.key ?? createUlid();
          await adapter.signal(sessionId, { id, body: { kind: "deliver", to, payload } });
          return { accepted: true };
        },
        async sessionFor(address: DeliveryAddress) {
          return await lookupAddress(canonicalAddress(address).key);
        },
        readStream(sessionId, from) {
          return adapter.readStream(sessionId, from);
        },
        async tail(sessionId) {
          let last = -1;
          for await (const line of adapter.readStream(sessionId, 0)) {
            last = line.position;
          }
          return last;
        },
        status(sessionId) {
          return adapter.status(sessionId);
        },
      };

      hosting.route({
        async deliver(token, payload) {
          const to = hookAddress(token);
          if ((await durable.sessionFor(to)) === undefined) return undefined;
          const result = await durable.deliver(to, payload);
          return result.accepted ? "delivered" : undefined;
        },
        runEnded: () => undefined,
        cancelRun: () => undefined,
        signInCallbacks: () => undefined,
      });

      return durable;
    },
  };
}

export async function runCustomEngineSession(
  sessionId: string,
  input: unknown,
  host: EngineSessionHost,
): Promise<void> {
  const app = getStartedApp();
  const start = input as SessionStartInput;
  const items: InboxItem[] = [];
  let seq = 0;
  let streamTail = -1;

  const streams = {
    async tail() {
      return streamTail;
    },
    async append(_id: string, _from: number, lines: readonly string[]) {
      for (const line of lines) {
        await host.emit(line);
        streamTail += 1;
      }
    },
    async close() {
      return;
    },
  };

  const steps = sessionSteps(app, { streams });

  const step: SessionStepCall = async (name, input, { key }) =>
    await host.step(key, async () => {
      let result: unknown;
      for (let attempt = 1; ; attempt += 1) {
        result = await steps.run(name, input, { attempt, key, sessionId });
        if (typeof result !== "object" || result === null || !("yielded" in result)) break;
      }
      return (await steps.load(result as never, sessionId)) as never;
    });

  const inbox = sessionInbox(
    sessionId,
    {
      async itemsAfter(afterSeq, limit) {
        return items.filter((item) => item.seq > afterSeq).slice(0, limit);
      },
      async arrival() {
        const event = await host.waitForEvent();
        if (event !== undefined && typeof event === "object" && event !== null) {
          seq += 1;
          items.push({ ...(event as Omit<InboxItem, "seq">), seq });
        }
      },
      async claim() {
        return { claimed: true };
      },
    },
    { throughSeq: 0 },
  );

  await runInternalSession(
    { sessionId, start },
    {
      deploymentId: app.platform.deployment.deploymentId() ?? "platform",
      inbox,
      stream: streams,
      adopted: async () => undefined,
      step,
      async next(wait) {
        const timeoutMs =
          wait?.until === undefined ? undefined : Math.max(0, wait.until - host.now());
        const event = await host.waitForEvent(timeoutMs);
        if (event === undefined) return "due";
        if (typeof event === "object" && event !== null) {
          seq += 1;
          items.push({ ...(event as Omit<InboxItem, "seq">), seq });
        }
        return "input";
      },
      now: () => host.now(),
      all: (entries) => Promise.allSettled(entries),
    },
  );
}
