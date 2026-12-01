import { createLogger } from "#internal/logging.js";
import { type OutboundAuthFn, vercelOidc } from "#public/agents/auth.js";
import {
  callDiscordApi,
  resolveDiscordBotToken,
  type DiscordApiOptions,
  type DiscordBotToken,
} from "#public/channels/discord/protocol.js";
import { asNonEmptyString, asRecord } from "#public/channels/shared/json.js";

const log = createLogger("discord.gateway");
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const SESSION_RESET_CLOSE_CODES = new Set([4007, 4009]);
const UNSENT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** Raised when Discord refuses the bot outright, so reconnecting cannot help. */
export class DiscordGatewayFatalError extends Error {}

/** Options for {@link runDiscordGatewayRelay}. */
export interface DiscordGatewayRelayOptions {
  readonly credentials?: { readonly botToken?: DiscordBotToken };
  readonly api?: Omit<DiscordApiOptions, "credentials">;
  readonly url?: string | URL;
  readonly route?: string;
  readonly auth?: OutboundAuthFn;
  readonly messageContent?: boolean;
  readonly signal?: AbortSignal;
}

interface GatewayDispatch {
  readonly op: 0;
  readonly t: string;
  readonly s: number;
  readonly d: unknown;
}

interface GatewayPayload {
  readonly op: number;
  readonly d: unknown;
  readonly s?: number | null;
  readonly t?: string | null;
}

/** Connects to the Discord Gateway and forwards `MESSAGE_CREATE` dispatches to the agent's Gateway route. */
export async function runDiscordGatewayRelay(
  options: DiscordGatewayRelayOptions = {},
): Promise<void> {
  const prodUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  const baseUrl =
    options.url !== undefined
      ? new URL(options.url)
      : prodUrl
        ? new URL(`https://${prodUrl}`)
        : undefined;
  if (!baseUrl) {
    throw new Error(
      "runDiscordGatewayRelay needs the eve deployment's URL: pass `url`, such as http://localhost:2000 for eve dev, or run it where VERCEL_PROJECT_PRODUCTION_URL is set.",
    );
  }
  const target = new URL(options.route ?? "/eve/v1/discord/gateway", baseUrl);
  const shutdown = options.signal ? undefined : listenForShutdown();
  const signal = options.signal ?? shutdown!.signal;
  const headers = outboundHeaders(options.auth);
  const intents = (1 << 9) | (1 << 12) | (options.messageContent === true ? 1 << 15 : 0);

  let tail = Promise.resolve();
  let pending = 0;
  const enqueue = (dispatch: GatewayDispatch) => {
    if (pending >= 500) {
      log.error("Discord Gateway backlog is full; dropped a dispatch", {
        event: dispatch.t,
        sequence: dispatch.s,
      });
      return;
    }
    pending += 1;
    tail = tail
      .then(() => forwardDispatch(target, headers, dispatch))
      .finally(() => {
        pending -= 1;
      });
  };

  log.info("Discord Gateway relay started", { target: target.href });
  try {
    let session: { readonly id: string; readonly resumeUrl: string } | undefined;
    let sequence: number | null = null;
    let failures = 0;
    let nextDelayMs: number | undefined;

    while (!signal.aborted) {
      let token: string;
      let url: string;
      try {
        token = await resolveDiscordBotToken(options.credentials?.botToken);
        if (session) {
          url = session.resumeUrl;
        } else {
          const res = await callDiscordApi({
            apiBaseUrl: options.api?.apiBaseUrl,
            botToken: token,
            fetch: options.api?.fetch,
            method: "GET",
            path: "/gateway/bot",
          });
          if (res.status === 401)
            throw new DiscordGatewayFatalError(
              "Discord rejected the bot token while looking up the Gateway URL.",
            );
          const gatewayUrl = asNonEmptyString(asRecord(res.body)?.url);
          if (!res.ok || !gatewayUrl)
            throw new Error(`Discord Gateway URL lookup failed with HTTP ${res.status}.`);
          url = gatewayUrl;
        }
      } catch (error) {
        if (error instanceof DiscordGatewayFatalError) throw error;
        log.warn("Discord Gateway connect failed", { error });
        await sleep(backoff(failures++), signal);
        continue;
      }

      if (signal.aborted) return;
      const closed = await new Promise<{ code: number; reason: string }>((resolve) => {
        const wsUrl = new URL(url);
        wsUrl.searchParams.set("v", "10");
        wsUrl.searchParams.set("encoding", "json");
        const socket = new WebSocket(wsUrl);
        let heartbeatTimer: NodeJS.Timeout | undefined;
        let closeTimer: NodeJS.Timeout | undefined;
        let heartbeatAcked = true;
        let settled = false;

        const settle = (code: number, reason: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(heartbeatTimer);
          clearTimeout(closeTimer);
          signal.removeEventListener("abort", onAbort);
          resolve({ code, reason });
        };
        const send = (p: { op: number; d: unknown }) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(p));
        };
        const close = (code: number, reason: string) => {
          if (socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED)
            return;
          socket.close(code, reason);
          closeTimer = setTimeout(() => settle(code, reason), 3_000);
        };
        const onAbort = () => close(1000, "shutdown");
        signal.addEventListener("abort", onAbort, { once: true });

        const heartbeat = (intervalMs: number) => {
          if (!heartbeatAcked) {
            close(4000, "heartbeat not acknowledged");
            return;
          }
          heartbeatAcked = false;
          send({ op: 1, d: sequence });
          heartbeatTimer = setTimeout(() => heartbeat(intervalMs), intervalMs);
        };

        socket.addEventListener("message", (event) => {
          if (settled) return;
          let payload: GatewayPayload;
          try {
            payload = JSON.parse(String(event.data)) as GatewayPayload;
          } catch {
            log.warn("Discord Gateway sent a payload that is not JSON");
            return;
          }
          if (typeof payload.s === "number") sequence = payload.s;
          switch (payload.op) {
            case 0:
              if (payload.t === "READY") {
                const ready = asRecord(payload.d);
                const id = asNonEmptyString(ready?.session_id);
                const resumeUrl = asNonEmptyString(ready?.resume_gateway_url);
                if (id && resumeUrl) session = { id, resumeUrl };
                failures = 0;
                log.info("Discord Gateway ready", { sessionId: session?.id });
              } else if (payload.t === "RESUMED") {
                failures = 0;
                log.info("Discord Gateway resumed", { sequence });
              } else if (payload.t === "MESSAGE_CREATE" && typeof payload.s === "number") {
                enqueue({ d: payload.d, op: 0, s: payload.s, t: payload.t });
              }
              return;
            case 1:
              send({ op: 1, d: sequence });
              return;
            case 7:
              nextDelayMs = 0;
              close(4000, "reconnect requested");
              return;
            case 9:
              if (payload.d !== true) {
                session = undefined;
                sequence = null;
              }
              nextDelayMs = 1_000 + Math.random() * 4_000;
              close(4000, "invalid session");
              return;
            case 10: {
              const intervalMs = Number(asRecord(payload.d)?.heartbeat_interval);
              heartbeatTimer = setTimeout(() => heartbeat(intervalMs), intervalMs * Math.random());
              send(
                session && sequence !== null
                  ? { op: 6, d: { seq: sequence, session_id: session.id, token } }
                  : {
                      op: 2,
                      d: {
                        intents,
                        properties: { browser: "eve", device: "eve", os: process.platform },
                        token,
                      },
                    },
              );
              return;
            }
            case 11:
              heartbeatAcked = true;
              return;
          }
        });
        socket.addEventListener("close", (e) => settle(e.code, e.reason));
      });
      if (signal.aborted) return;

      if (FATAL_CLOSE_CODES.has(closed.code)) {
        throw new DiscordGatewayFatalError(
          `Discord closed the Gateway with ${closed.code} (${closed.reason}). Check the bot token and that every requested intent is enabled under Bot in the Discord Developer Portal.`,
        );
      }
      if (SESSION_RESET_CLOSE_CODES.has(closed.code)) {
        session = undefined;
        sequence = null;
      }
      const delayMs = nextDelayMs ?? backoff(failures++);
      nextDelayMs = undefined;
      log.warn("Discord Gateway closed", {
        code: closed.code,
        reason: closed.reason,
        retryInMs: Math.round(delayMs),
      });
      await sleep(delayMs, signal);
    }
  } finally {
    shutdown?.dispose();
    if (pending > 0) {
      const timeout = new AbortController();
      await Promise.race([tail, sleep(8_000, timeout.signal)]);
      timeout.abort();
    }
    if (pending > 0)
      log.warn("Discord Gateway relay stopped with undelivered dispatches", { pending });
  }
}

async function forwardDispatch(
  url: URL,
  headers: () => Promise<Readonly<Record<string, string>>>,
  dispatch: GatewayDispatch,
): Promise<void> {
  const body = JSON.stringify(dispatch);
  const fields = { event: dispatch.t, sequence: dispatch.s };
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const res = await fetch(url, {
        body,
        headers: { "content-type": "application/json", ...(await headers()) },
        method: "POST",
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) return;
      const detail = (await res.text()).slice(0, 200);
      if (res.status >= 500) {
        log.error("Gave up forwarding a Discord dispatch that eve may have received", {
          ...fields,
          detail,
          status: res.status,
        });
        return;
      }
      if (res.status !== 429) {
        log.error("eve rejected a forwarded Discord dispatch", {
          ...fields,
          detail,
          status: res.status,
          hint:
            res.status === 401 || res.status === 403
              ? "eve did not accept the relay's credentials. On Vercel, check that the relay runs in the same project as the agent."
              : `Check that ${url.href} is the agent's discordChannel({ gateway }) route.`,
        });
        return;
      }
      log.warn("Retrying a forwarded Discord dispatch", {
        ...fields,
        attempt,
        detail,
        status: res.status,
      });
    } catch (error) {
      const code = (
        (error instanceof Error ? error.cause : undefined) as { code?: unknown } | undefined
      )?.code;
      if (typeof code !== "string" || !UNSENT_ERROR_CODES.has(code)) {
        log.error("Gave up forwarding a Discord dispatch that eve may have received", {
          ...fields,
          error,
        });
        return;
      }
      log.warn("Retrying a forwarded Discord dispatch", { ...fields, attempt, error });
    }
    if (attempt < 5) await sleep(Math.min(30_000, 1_000 * 2 ** (attempt - 1)));
  }
  log.error("Gave up forwarding a Discord dispatch", { ...fields, attempts: 5 });
}

function outboundHeaders(
  auth: OutboundAuthFn | undefined,
): () => Promise<Readonly<Record<string, string>>> {
  if (auth) return async () => (await auth()).headers;
  const oidc = vercelOidc();
  let warned = false;
  return async () => {
    try {
      return (await oidc()).headers;
    } catch (error) {
      if (!warned) {
        warned = true;
        log.warn("No Vercel OIDC token; forwarding without credentials", { error });
      }
      return {};
    }
  };
}

function listenForShutdown(): { readonly signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const signals = ["SIGTERM", "SIGINT"] as const;
  const onSignal = (signal: NodeJS.Signals) => {
    log.info("Discord Gateway relay shutting down", { signal });
    controller.abort();
  };
  for (const s of signals) process.once(s, onSignal);
  return {
    signal: controller.signal,
    dispose: () => {
      for (const s of signals) process.off(s, onSignal);
    },
  };
}

const backoff = (failures: number) =>
  Math.min(60_000, 1_000 * 2 ** failures) * (0.5 + Math.random() / 2);

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}
