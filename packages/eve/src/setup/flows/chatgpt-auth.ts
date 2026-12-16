import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

import { createProcessOutputBuffer } from "#setup/primitives/process-output.js";

import {
  ChatGptInvalidStoredSessionError,
  getDefaultChatGptCredentialStore,
  type ChatGptCredentialStore,
} from "#models/openai/chatgpt/credential-store.js";
import {
  CHATGPT_CLIENT_ID,
  CHATGPT_ISSUER,
  requestChatGptTokens,
  readChatGptAuthResponse,
  type ChatGptCredentials,
} from "#models/openai/chatgpt/oauth.js";
import {
  getDefaultCodexTokenBroker,
  type CodexTokenBroker,
} from "#models/openai/chatgpt/token-broker.js";
import { isErrnoCode, isObject } from "#shared/guards.js";
import { openUrl } from "#setup/primitives/open-url.js";
import { WizardCancelledError } from "#setup/step.js";

const LOGIN_TIMEOUT_MS = 5 * 60_000;
const CALLBACK_PORT = 1455;
const REDIRECT_URI = `http://localhost:${CALLBACK_PORT}/auth/callback`;

function resolveCallbackPort(): number {
  const raw = process.env.EVE_CHATGPT_CALLBACK_PORT;
  if (raw === undefined || raw === "") return CALLBACK_PORT;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65_535 ? parsed : CALLBACK_PORT;
}

interface ChatGptAuthOptions {
  readonly signal?: AbortSignal;
  readonly broker?: CodexTokenBroker;
  readonly codexLogin?: (signal?: AbortSignal) => Promise<void>;
  readonly store?: ChatGptCredentialStore;
  readonly fetch?: typeof fetch;
  readonly open?: (url: string) => void;
  readonly log?: (message: string) => void;
  readonly headless?: boolean;
}

export async function ensureChatGptAuth(options: ChatGptAuthOptions = {}): Promise<void> {
  const broker = options.broker ?? getDefaultCodexTokenBroker();
  const store = options.store ?? getDefaultChatGptCredentialStore();
  options.signal?.throwIfAborted();
  const state = await broker.refreshState();
  if (state.kind === "ready") return;
  const owner = broker.credentialOwner();
  if (owner === undefined) {
    throw new Error("ChatGPT credential owner could not be resolved.");
  }
  if (owner === "codex") {
    if (state.kind === "unavailable") throw new Error(state.reason);
    try {
      const log = options.log ?? ((message: string) => process.stdout.write(`${message}\n`));
      await (options.codexLogin ?? ((signal) => loginWithCodex(signal, log)))(options.signal);
      await assertChatGptAuthReady(
        broker,
        "Codex login completed without a usable ChatGPT session.",
      );
      return;
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
      const reprobed = await broker.refreshState();
      if (broker.credentialOwner() !== "eve") throw error;
      if (reprobed.kind === "ready") return;
      if (reprobed.kind === "unavailable") throw new Error(reprobed.reason);
    }
  }

  try {
    await store.read();
  } catch (error) {
    if (!(error instanceof ChatGptInvalidStoredSessionError)) throw error;
  }
  await signInWithOwnedCredentials(options, broker, store);
}

async function signInWithOwnedCredentials(
  options: ChatGptAuthOptions,
  broker: CodexTokenBroker,
  store: ChatGptCredentialStore,
): Promise<void> {
  const controller = new AbortController();
  const cancel = (): void => controller.abort(new WizardCancelledError());
  process.once("SIGINT", cancel);
  const timeout = setTimeout(
    () => controller.abort(new Error("ChatGPT sign-in timed out. Retry from /model.")),
    LOGIN_TIMEOUT_MS,
  );
  const signal = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])]);
  const log = options.log ?? ((message: string) => process.stdout.write(`${message}\n`));
  const open = options.open ?? openUrl;
  try {
    const headless = options.headless ?? Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY);
    const tokens = headless
      ? await deviceLogin({ ...options, signal, log, open })
      : await browserLogin({ ...options, signal, log, open });
    signal.throwIfAborted();
    await store.update(
      async () => {
        signal.throwIfAborted();
        return tokens;
      },
      { replace: true },
    );
    await assertChatGptAuthReady(
      broker,
      "ChatGPT sign-in could not be verified. Retry from /model.",
    );
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timeout);
    process.removeListener("SIGINT", cancel);
  }
}

async function assertChatGptAuthReady(broker: CodexTokenBroker, message: string): Promise<void> {
  const refreshed = await broker.refreshState();
  if (refreshed.kind !== "ready") throw new Error(message);
}

async function loginWithCodex(
  signal: AbortSignal | undefined,
  log: (message: string) => void,
): Promise<void> {
  const child = spawn("codex", ["login"], {
    stdio: ["ignore", "pipe", "pipe"],
    ...(signal !== undefined && { signal }),
  });
  const output = createProcessOutputBuffer(({ text }) => log(text));
  child.stdout.on("data", (chunk: Buffer) => output.write("stdout", chunk));
  child.stderr.on("data", (chunk: Buffer) => output.write("stderr", chunk));
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`codex login failed (${signal ?? code ?? "unknown"}).`));
      });
    });
  } finally {
    output.flush();
  }
}

type LoginOptions = ChatGptAuthOptions & {
  signal: AbortSignal;
  log: (message: string) => void;
  open: (url: string) => void;
};

async function browserLogin(options: LoginOptions): Promise<ChatGptCredentials> {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const callback = Promise.withResolvers<string>();
  void callback.promise.catch(() => {});
  const server = createServer(
    { requestTimeout: 10_000, headersTimeout: 10_000, maxHeaderSize: 8192 },
    (request, response) => {
      const url = URL.parse(request.url ?? "", REDIRECT_URI);
      response.setHeader("content-type", "text/plain; charset=utf-8");
      response.setHeader("cache-control", "no-store");
      if (request.method !== "GET" || url?.pathname !== "/auth/callback") {
        response.writeHead(404).end("Not found.");
        return;
      }
      if (url.searchParams.get("state") !== state) {
        response
          .writeHead(400)
          .end("This sign-in belongs to another attempt. Return to eve and use its sign-in link.");
        return;
      }
      if (url.searchParams.has("error")) {
        response.writeHead(400).end("ChatGPT sign-in was declined. Return to eve to retry.");
        callback.reject(new Error("ChatGPT sign-in was declined. Retry from /model."));
        return;
      }
      const code = url.searchParams.get("code");
      if (!code) {
        response.writeHead(400).end("Missing authorization code.");
        return;
      }
      response.end(
        "Authorization received. Return to eve to finish connecting your ChatGPT subscription.",
      );
      callback.resolve(code);
    },
  );
  server.maxConnections = 10;
  const abort = (): void => callback.reject(options.signal.reason);
  options.signal.addEventListener("abort", abort, { once: true });
  try {
    options.signal.throwIfAborted();
    const requestedPort = resolveCallbackPort();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(requestedPort, "127.0.0.1", resolve);
      });
    } catch (error) {
      if (!isErrnoCode(error, "EADDRINUSE"))
        throw new Error(
          `Could not start ChatGPT sign-in on localhost:${requestedPort}. Free the port and retry from /model.`,
        );
      options.log("Local sign-in port is in use. Continuing with a device code.");
      return await deviceLogin(options);
    }
    options.signal.throwIfAborted();
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : requestedPort;
    const redirectUri = `http://localhost:${port}/auth/callback`;
    const authorization = new URL(`${CHATGPT_ISSUER}/oauth/authorize`);
    authorization.search = new URLSearchParams({
      response_type: "code",
      client_id: CHATGPT_CLIENT_ID,
      redirect_uri: redirectUri,
      scope: "openid profile email offline_access",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      id_token_add_organizations: "true",
      codex_cli_simplified_flow: "true",
      state,
      originator: "eve",
    }).toString();
    options.log(
      `Sign in to ChatGPT in your browser:\n${authorization.href}\nWaiting for sign-in. Press Ctrl+C to cancel.`,
    );
    options.open(authorization.href);
    const code = await callback.promise;
    return await requestChatGptTokens(
      {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
      },
      options,
    );
  } finally {
    options.signal.removeEventListener("abort", abort);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function deviceLogin(options: LoginOptions): Promise<ChatGptCredentials> {
  const device = await deviceRequest("usercode", { client_id: CHATGPT_CLIENT_ID }, options);
  if (!device.ok)
    throw new Error(
      `ChatGPT device sign-in is unavailable (HTTP ${device.status}). Enable device code authorization in ChatGPT Settings > Security, then retry from /model.`,
    );
  const value = await readChatGptAuthResponse(device);
  if (
    !isObject(value) ||
    typeof value.device_auth_id !== "string" ||
    !value.device_auth_id ||
    typeof value.user_code !== "string" ||
    !/^[A-Z0-9-]{4,32}$/iu.test(value.user_code)
  ) {
    throw new Error("ChatGPT returned an invalid device code. Retry from /model.");
  }
  const interval = Math.min(30, Math.max(1, Number(value.interval) || 5)) * 1000;
  const url = `${CHATGPT_ISSUER}/codex/device`;
  options.log(
    `Open ${url} and enter code: ${value.user_code}\nIf prompted, enable device code authorization in ChatGPT Settings > Security.\nWaiting for sign-in. Press Ctrl+C to cancel.`,
  );
  options.open(url);
  for (;;) {
    await delay(interval + 1000, undefined, { signal: options.signal });
    const response = await deviceRequest(
      "token",
      { device_auth_id: value.device_auth_id, user_code: value.user_code },
      options,
    );
    if (response.status === 403 || response.status === 404) continue;
    if (!response.ok)
      throw new Error(
        `ChatGPT device sign-in failed (HTTP ${response.status}). Retry from /model.`,
      );
    const result = await readChatGptAuthResponse(response);
    if (
      !isObject(result) ||
      typeof result.authorization_code !== "string" ||
      !result.authorization_code ||
      typeof result.code_verifier !== "string" ||
      !result.code_verifier
    )
      throw new Error("ChatGPT returned an invalid device authorization. Retry from /model.");
    return requestChatGptTokens(
      {
        grant_type: "authorization_code",
        code: result.authorization_code,
        code_verifier: result.code_verifier,
        redirect_uri: `${CHATGPT_ISSUER}/deviceauth/callback`,
      },
      options,
    );
  }
}

async function deviceRequest(
  path: "usercode" | "token",
  body: Record<string, string>,
  options: LoginOptions,
): Promise<Response> {
  try {
    return await (options.fetch ?? fetch)(`${CHATGPT_ISSUER}/api/accounts/deviceauth/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "eve" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]),
    });
  } catch {
    options.signal.throwIfAborted();
    throw new Error(
      "Could not reach ChatGPT device sign-in. Check your connection and retry from /model.",
    );
  }
}
