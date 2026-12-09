import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { runtime, world } from "./runtime.ts";

const encoder = new TextEncoder();
const PAUSES = new Set(["turn.settled", "turn.paused", "interaction.opened"]);

// POST /api/chat { sessionId?, message } -> text/event-stream of the new turn's events.
async function chat(request: Request): Promise<Response> {
  const body = (await request.json()) as { sessionId?: string; message?: string };
  if (typeof body.message !== "string")
    return Response.json({ error: "message is required" }, { status: 400 });
  const session = runtime.session(body.sessionId);
  // Returns once the message is durable; the turn keeps running even if the client disconnects.
  const accepted = await session.send(body.message, {
    abortSignal: request.signal,
    detached: true,
  });
  const stop = new AbortController();
  request.signal.addEventListener("abort", () => stop.abort(), { once: true });
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown) =>
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      send("accepted", { deliveryId: accepted.deliveryId, sessionId: session.sessionId });
      let turnId: string | undefined;
      try {
        for await (const event of session.stream({ signal: stop.signal })) {
          if (turnId === undefined) {
            if (
              event.type === "delivery.consumed" &&
              event.data.deliveryId === accepted.deliveryId
            ) {
              turnId = event.data.turnId;
            }
            continue;
          }
          const eventTurn =
            event.scope?.turnId ?? ("turnId" in event.data ? event.data.turnId : undefined);
          if (eventTurn !== undefined && eventTurn !== turnId) continue;
          send(event.type, event.data);
          // The turn ends, or parks on an approval or question until someone answers.
          if (eventTurn === turnId && PAUSES.has(event.type)) break;
        }
      } finally {
        stop.abort();
        controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: { "cache-control": "no-cache", "content-type": "text/event-stream" },
  });
}

// POST /api/answer { sessionId, interactionId, optionId?, text? } -> the resumed turn's result.
async function answer(request: Request): Promise<Response> {
  const body = (await request.json()) as {
    sessionId: string;
    interactionId: string;
    optionId?: string;
    text?: string;
  };
  const result = await runtime
    .session(body.sessionId)
    .answer(body.interactionId, { optionId: body.optionId, text: body.text });
  return Response.json({ output: result.settledTurn?.output, status: result.status });
}

export async function handle(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (request.method !== "POST") return new Response("Not found", { status: 404 });
  if (pathname === "/api/chat") return chat(request);
  if (pathname === "/api/answer") return answer(request);
  // Queue deliveries from the World: wakes, maxDuration handovers, and ctx.sleep() alarms.
  if (pathname === "/.well-known/workflow/v1/flow") return runtime.handleQueue(request);
  return new Response("Not found", { status: 404 });
}

function toRequest(req: IncomingMessage, signal: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else if (Array.isArray(value)) for (const each of value) headers.append(name, each);
  }
  return new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
    body:
      req.method === "GET" || req.method === "HEAD"
        ? undefined
        : (Readable.toWeb(req) as ReadableStream),
    duplex: "half",
    headers,
    method: req.method,
    signal,
  } as RequestInit);
}

async function serve(req: IncomingMessage, res: ServerResponse) {
  const aborted = new AbortController();
  res.on("close", () => aborted.abort());
  const response = await handle(toRequest(req, aborted.signal)).catch((error: unknown) =>
    Response.json({ error: String(error) }, { status: 500 }),
  );
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body === null) return void res.end();
  for await (const chunk of response.body) res.write(chunk);
  res.end();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await world.start?.();
  const port = Number(process.env.PORT ?? 3000);
  createServer((req, res) => void serve(req, res)).listen(port, () => {
    console.log(`eve World runtime example on http://localhost:${port}`);
  });
}
