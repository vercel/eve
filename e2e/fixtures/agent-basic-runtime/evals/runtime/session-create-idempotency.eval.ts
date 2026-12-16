import { interceptFetchOrigin } from "@eve-e2e/config/frontend";
import { Client, type SessionStreamEvent } from "eve/client";
import { defineEval, type EveEvalContext, type EveEvalTargetHandle } from "eve/evals";
import { satisfies } from "eve/evals/expect";

interface CreateSessionResponse {
  readonly ok: true;
  readonly sessionId: string;
  readonly status: "accepted";
}

const PRINCIPAL_A = "Bearer e2e-create-once-a";
const PRINCIPAL_B = "Bearer e2e-create-once-b";

export default defineEval({
  description:
    "Concurrent create candidates converge on one owner, serial retries resolve it, and issuers remain isolated.",
  async test(t) {
    const operationId = `session-create-idempotency-${crypto.randomUUID()}`;
    const message = `CREATE-ONCE-INITIAL-${crypto.randomUUID()}`;
    const [first, concurrent] = await Promise.all([
      createSession(t.target, PRINCIPAL_A, operationId, message),
      createSession(t.target, PRINCIPAL_A, operationId, message),
    ]);

    const acceptedCandidates = new Set([first.sessionId, concurrent.sessionId]);
    let replay: CreateSessionResponse | undefined;
    for (const delayMs of [100, 200, 400, 800, 1_600]) {
      await t.sleep(delayMs);
      const retry = await createSession(t.target, PRINCIPAL_A, operationId, message);
      if (acceptedCandidates.has(retry.sessionId)) {
        replay = retry;
        break;
      }
      acceptedCandidates.add(retry.sessionId);
    }
    if (replay === undefined) {
      throw new Error("The operation owner was not resolvable after startup.");
    }

    const otherIssuer = await createSession(t.target, PRINCIPAL_B, operationId, message);
    await t.require(
      otherIssuer,
      satisfies(
        (value: CreateSessionResponse) => value.sessionId !== replay.sessionId,
        "the same operation under another issuer owns a distinct session",
      ),
    );

    // Each session's stream is read with the credentials of the principal that created it.
    const [firstTurn, issuerTurn] = await Promise.all([
      readFirstTurn(t, PRINCIPAL_A, replay.sessionId),
      readFirstTurn(t, PRINCIPAL_B, otherIssuer.sessionId),
    ]);
    // A real model may take extra tool steps on the opaque marker message, so
    // duplicate execution is detected by a repeated turn, not a model run count.
    await expectSingleTurn(t, firstTurn, message);
    await expectSingleTurn(t, issuerTurn, message);

    const probe = `CREATE-ONCE-PROBE-${crypto.randomUUID()}`;
    const probeTurn = await t.target
      .attach(replay.sessionId, {
        startIndex: (firstTurn.at(-1)?.meta.position.line ?? -1) + 1,
      })
      .send(probe, { headers: { authorization: PRINCIPAL_A } });
    probeTurn.expectOk();
    probeTurn.event("delivery.consumed", { count: 1, data: { parts: [{ text: probe }] } });
    probeTurn.event("turn.started", { count: 1 });
  },
});

async function createSession(
  target: EveEvalTargetHandle,
  authorization: string,
  operationId: string,
  message: string,
): Promise<CreateSessionResponse> {
  const response = await target.fetch("/eve/v1/session", {
    body: JSON.stringify({ message, operationId }),
    headers: { authorization, "content-type": "application/json" },
    method: "POST",
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`POST /eve/v1/session failed (${response.status}): ${text}`);
  return JSON.parse(text) as CreateSessionResponse;
}

async function readFirstTurn(
  t: EveEvalContext,
  authorization: string,
  sessionId: string,
): Promise<SessionStreamEvent[]> {
  const origin = `https://${crypto.randomUUID()}.invalid`;
  const release = interceptFetchOrigin(origin, async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return await t.target.fetch(`${url.pathname}${url.search}`, init);
  });
  try {
    const client = new Client({ baseUrl: origin, headers: { authorization } });
    const events: SessionStreamEvent[] = [];
    for await (const event of client.sessions.attach(sessionId).stream({ signal: t.abortSignal })) {
      events.push(event);
      if (event.type === "turn.settled") return events;
    }
    throw new Error(`Session ${sessionId} ended before its first turn settled.`);
  } finally {
    release();
  }
}

async function expectSingleTurn(
  t: EveEvalContext,
  events: readonly SessionStreamEvent[],
  message: string,
): Promise<void> {
  await t.require(
    events,
    satisfies(
      (read: readonly SessionStreamEvent[]) =>
        read.filter((event) => event.type === "turn.started").length === 1 &&
        read.filter(
          (event) =>
            event.type === "delivery.consumed" &&
            JSON.stringify(event.data).includes(JSON.stringify(message)),
        ).length === 1 &&
        read.some(
          (event) =>
            event.type === "turn.settled" &&
            (event.data as { outcome?: unknown }).outcome === "completed",
        ),
      "the created session ran its initial message in exactly one completed turn",
    ),
  );
}
