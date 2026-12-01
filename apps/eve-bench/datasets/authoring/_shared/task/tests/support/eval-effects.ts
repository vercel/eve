import { expect, test, vi } from "vitest";

import { importProjectEve, load, readRequest } from "./eval-harness.ts";

export function expectSource(read: string | (() => string), ...required: RegExp[]) {
  for (const pattern of required)
    expect(typeof read === "function" ? read() : read).toMatch(pattern);
}

export function sourceTests(
  read: () => string,
  cases: readonly [name: string, ...required: RegExp[]][],
) {
  for (const [name, ...required] of cases) test(name, () => expectSource(read, ...required));
}

type RecordedRequest = Awaited<ReturnType<typeof readRequest>>;
interface RequestExpectation {
  method?: string;
  url?: string;
  endpoint?: string;
  query?: [key: string, value: string];
  authorization?: string;
  json?: Record<string, unknown>;
  jsonContaining?: Record<string, unknown>;
}

export function expectRequest(call: RecordedRequest, expected: RequestExpectation) {
  const url =
    expected.endpoint === undefined && expected.query === undefined ? undefined : new URL(call.url);
  if (expected.method !== undefined) expect(call.method).toBe(expected.method);
  if (expected.url !== undefined) expect(call.url).toBe(expected.url);
  if (expected.endpoint !== undefined) expect(url!.origin + url!.pathname).toBe(expected.endpoint);
  if (expected.query) expect(url!.searchParams.get(expected.query[0])).toBe(expected.query[1]);
  if (expected.authorization !== undefined)
    expect(call.headers.get("authorization")).toBe(expected.authorization);
  if (expected.json) expect(JSON.parse(call.body)).toEqual(expected.json);
  if (expected.jsonContaining) expect(JSON.parse(call.body)).toMatchObject(expected.jsonContaining);
}

export function stubFetchWith<T>(respond: (input: T, init?: RequestInit) => Promise<Response>) {
  const fetch = vi.fn(respond);
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

export function requests(fetch: { mock: { calls: ReadonlyArray<[unknown, RequestInit?]> } }) {
  return Promise.all(fetch.mock.calls.map(([input, init]) => readRequest(input, init)));
}

export const httpAccepted = async () => new Response(null, { status: 202 });
export const httpOutages = [
  async () => {
    throw new TypeError("fetch failed");
  },
  async () => new Response("unavailable", { status: 503 }),
];

export function deliveries<Entry, Receipt>(receipt: () => Receipt) {
  const entries: Entry[] = [];
  const pending: Promise<unknown>[] = [];
  return {
    entries,
    waitUntil: (task: Promise<unknown>) => pending.push(task),
    drain: () => Promise.all(pending),
    sender: (entry: (message: unknown, options?: { auth?: unknown }) => Entry) => ({
      send: async (message: unknown, options?: { auth?: unknown }) => {
        entries.push(entry(message, options));
        return receipt();
      },
    }),
  };
}

interface CompletedCall {
  callId: string;
  name: string;
  input: unknown;
  output: unknown;
}

export async function settledCall(
  { callId, name, input, output }: CompletedCall,
  options?: { eveRoot: string; finishTurn: true },
) {
  const { emptySessionView, foldEvents } = await importProjectEve("./events", options?.eveRoot);
  const facts: { type: string; data: Record<string, unknown> }[] = [
    { type: "session.started", data: {} },
    { type: "turn.started", data: { turnId: "turn-1", cause: { deliveryId: "d" }, follows: null } },
    { type: "model.requested", data: { runId: "run-1", owner: { turnId: "turn-1" } } },
    {
      type: "call.requested",
      data: { callId, owner: { runId: "run-1" }, capability: { kind: "tool", name }, input },
    },
    { type: "call.started", data: { callId } },
    { type: "call.settled", data: { callId, outcome: "completed", output } },
  ];
  if (options?.finishTurn)
    facts.push(
      { type: "model.settled", data: { runId: "run-1", outcome: "completed" } },
      { type: "turn.settled", data: { turnId: "turn-1", outcome: "completed" } },
    );
  const at = new Date().toISOString();
  const view = foldEvents(
    emptySessionView(),
    facts.map((fact, line) => ({ ...fact, meta: { position: { line, index: 0 }, at } })),
  );
  return { view, event: facts.at(-1), line: facts.length - 1 };
}

export function hookContext(
  agent: string,
  session: unknown,
  line: number,
  view: unknown,
  idempotencyKey: string,
  channel?: { kind: string },
) {
  const scope: { agent: { name: string }; channel?: { kind: string } } = { agent: { name: agent } };
  if (channel !== undefined) scope.channel = channel;
  return {
    ...scope,
    session,
    position: { line, index: 0 },
    view,
    turn: { id: "turn-1" },
    now: new Date(),
    occurrence: { idempotencyKey, abortSignal: new AbortController().signal },
    memo: (_key: string, compute: () => unknown) => compute(),
    cancel: vi.fn(),
  };
}

export async function hookHandlers(file: string, event: string) {
  const events = (await load(file))?.events ?? {};
  return [events[event], events["*"]].filter(Boolean);
}
