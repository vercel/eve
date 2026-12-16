import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";

import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { isErrnoCode, isObject } from "#shared/guards.js";
import {
  extractCodexAccountIdFromToken,
  extractCodexAccountLabelFromToken,
  readCodexJwtExpirationMs,
} from "./auth.js";
import { ChatGptSignInRequiredError } from "./oauth.js";
import {
  ChatGptSignedOutError,
  isChatGptTokenFresh,
  type ChatGptToken,
  type ChatGptTokenResolutionInput,
} from "./token.js";

interface RpcError {
  readonly code?: number;
  readonly message?: string;
}

interface RpcResponse {
  readonly error?: RpcError;
  readonly id?: number;
  readonly result?: unknown;
}

export interface CodexAuthStatus {
  readonly authMethod?: string;
  readonly authToken?: string;
  readonly requiresOpenaiAuth?: boolean;
}

export interface CodexAppServer {
  resolveToken(input: ChatGptTokenResolutionInput): Promise<ChatGptToken>;
  restart?(): void;
}

export interface CodexAppServerProcess {
  readonly stderr: ChildProcessWithoutNullStreams["stderr"];
  readonly stdin: ChildProcessWithoutNullStreams["stdin"];
  readonly stdout: ChildProcessWithoutNullStreams["stdout"];
  kill(): boolean;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  unref(): void;
}

type SpawnCodexAppServer = (
  command: string,
  args: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv;
    stdio: ["pipe", "pipe", "pipe"];
  },
) => CodexAppServerProcess;

export interface CodexAppServerOptions {
  readonly command?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly spawnProcess?: SpawnCodexAppServer;
}

export class CodexBinaryNotFoundError extends Error {
  constructor(cause?: unknown) {
    super("The `codex` CLI was not found.", { cause });
    this.name = "CodexBinaryNotFoundError";
  }
}

export class CodexAppServerClient implements CodexAppServer {
  readonly #command: string;
  readonly #env: NodeJS.ProcessEnv | undefined;
  readonly #spawnProcess: SpawnCodexAppServer;
  #connection: Promise<CodexAppServerConnection> | undefined;

  constructor(options: CodexAppServerOptions = {}) {
    this.#command = options.command ?? "codex";
    this.#env = options.env;
    this.#spawnProcess = options.spawnProcess ?? spawnCodexAppServer;
  }

  async resolveToken(input: ChatGptTokenResolutionInput): Promise<ChatGptToken> {
    let status = await this.#getAuthStatus(input.forceRefresh);
    if (status.authMethod !== "chatgpt" || status.authToken === undefined) {
      throw input.forceRefresh
        ? new ChatGptSignInRequiredError()
        : new ChatGptSignedOutError(
            "ChatGPT subscription is not signed in to Codex. Run `codex login` or sign in from /login.",
          );
    }
    let token = tokenFromCodex(status.authToken);
    if (!input.forceRefresh && !isChatGptTokenFresh(token, input.now())) {
      status = await this.#getAuthStatus(true);
      if (status.authMethod !== "chatgpt" || status.authToken === undefined) {
        throw new ChatGptSignInRequiredError();
      }
      token = tokenFromCodex(status.authToken);
    }
    return token;
  }

  async #getAuthStatus(refreshToken: boolean): Promise<CodexAuthStatus> {
    const connection = await this.#connect();
    try {
      return await connection.getAuthStatus({ refreshToken });
    } catch (error) {
      if (connection.exited) this.#connection = undefined;
      throw error;
    }
  }

  restart(): void {
    const connection = this.#connection;
    this.#connection = undefined;
    void connection?.then((value) => value.close()).catch(() => undefined);
  }

  #connect(): Promise<CodexAppServerConnection> {
    if (this.#connection === undefined) {
      this.#connection = CodexAppServerConnection.start({
        command: this.#command,
        env: this.#env,
        spawnProcess: this.#spawnProcess,
      }).catch((error: unknown) => {
        this.#connection = undefined;
        throw error;
      });
    }
    return this.#connection;
  }
}

interface PendingRpcRequest {
  readonly reject: (error: Error) => void;
  readonly resolve: (value: unknown) => void;
}

type ConnectionState =
  | { readonly status: "open"; readonly pending: Map<number, PendingRpcRequest> }
  | { readonly status: "closed"; readonly failure: Error };

function transitionConnection(
  state: ConnectionState,
  event: { readonly type: "fail"; readonly failure: Error },
): { readonly next: ConnectionState; readonly rejected: readonly PendingRpcRequest[] } {
  switch (state.status) {
    case "open": {
      const rejected = [...state.pending.values()];
      state.pending.clear();
      return { next: { status: "closed", failure: event.failure }, rejected };
    }
    case "closed":
      return { next: state, rejected: [] };
  }
}

class CodexAppServerConnection {
  readonly #child: CodexAppServerProcess;
  readonly #lines: Interface;
  #nextId = 1;
  #state: ConnectionState = { status: "open", pending: new Map() };

  private constructor(child: CodexAppServerProcess) {
    this.#child = child;
    child.unref();
    unrefStream(child.stdin);
    unrefStream(child.stdout);
    unrefStream(child.stderr);
    child.stderr.resume();
    this.#lines = createInterface({ input: child.stdout });
    this.#lines.on("line", (line) => this.#handleLine(line));
    child.once("error", (error) => this.#fail(error));
    child.once("exit", (code, signal) => {
      const suffix = signal === null ? `code ${code ?? "unknown"}` : `signal ${signal}`;
      this.#fail(new Error(`Codex app-server exited with ${suffix}.`));
    });
  }

  get exited(): boolean {
    return this.#state.status === "closed";
  }

  close(): void {
    this.#child.kill();
    this.#fail(new Error("Codex app-server connection was restarted."));
  }

  static async start(input: {
    readonly command: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly spawnProcess: SpawnCodexAppServer;
  }): Promise<CodexAppServerConnection> {
    let child: CodexAppServerProcess;
    try {
      child = input.spawnProcess(input.command, ["app-server", "--stdio"], {
        env: input.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      throw appServerError(error);
    }

    const connection = new CodexAppServerConnection(child);
    try {
      await connection.#request("initialize", {
        capabilities: null,
        clientInfo: {
          name: "eve",
          title: "eve",
          version: resolveInstalledPackageInfo().version,
        },
      });
      connection.#notify("initialized", {});
      return connection;
    } catch (error) {
      child.kill();
      throw error;
    }
  }

  async getAuthStatus(input: { readonly refreshToken: boolean }): Promise<CodexAuthStatus> {
    const value = await this.#request("getAuthStatus", {
      includeToken: true,
      refreshToken: input.refreshToken,
    });
    if (!isObject(value)) {
      throw new Error("Codex app-server returned an invalid authentication response.");
    }
    return {
      ...(typeof value.authMethod === "string" && { authMethod: value.authMethod }),
      ...(typeof value.authToken === "string" && { authToken: value.authToken }),
      ...(typeof value.requiresOpenaiAuth === "boolean" && {
        requiresOpenaiAuth: value.requiresOpenaiAuth,
      }),
    };
  }

  #request(method: string, params: unknown): Promise<unknown> {
    if (this.#state.status === "closed") {
      return Promise.reject(this.#state.failure);
    }
    const { pending } = this.#state;
    const id = this.#nextId++;
    const response = new Promise<unknown>((resolve, reject) => {
      pending.set(id, { reject, resolve });
    });
    this.#write({ id, method, params });
    return response;
  }

  #notify(method: string, params: unknown): void {
    if (this.#state.status === "closed") {
      throw this.#state.failure;
    }
    this.#write({ method, params });
  }

  #write(value: unknown): void {
    this.#child.stdin.write(`${JSON.stringify(value)}\n`);
  }

  #handleLine(line: string): void {
    if (this.#state.status === "closed") return;
    let value: RpcResponse;
    try {
      value = JSON.parse(line) as RpcResponse;
    } catch {
      return;
    }
    if (typeof value.id !== "number") return;
    const pending = this.#state.pending.get(value.id);
    if (pending === undefined) return;
    this.#state.pending.delete(value.id);
    if (value.error !== undefined) {
      pending.reject(
        new Error(value.error.message ?? `Codex app-server request failed (${value.error.code}).`),
      );
      return;
    }
    pending.resolve(value.result);
  }

  #fail(error: Error): void {
    if (this.#state.status === "closed") return;
    const failure = appServerError(error);
    const { next, rejected } = transitionConnection(this.#state, { type: "fail", failure });
    this.#state = next;
    this.#lines.close();
    for (const pending of rejected) pending.reject(failure);
  }
}

function spawnCodexAppServer(
  command: string,
  args: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv;
    stdio: ["pipe", "pipe", "pipe"];
  },
): CodexAppServerProcess {
  return spawn(command, [...args], options);
}

function unrefStream(stream: NodeJS.ReadableStream | NodeJS.WritableStream): void {
  if ("unref" in stream && typeof stream.unref === "function") stream.unref();
}

function tokenFromCodex(token: string): ChatGptToken {
  const accountId = extractCodexAccountIdFromToken(token);
  const accountLabel = extractCodexAccountLabelFromToken(token);
  const expiresAt = readCodexJwtExpirationMs(token);
  return {
    token,
    ...(accountId !== undefined && { accountId }),
    ...(accountLabel !== undefined && { accountLabel }),
    ...(expiresAt !== undefined && { expiresAt }),
  };
}

function appServerError(error: unknown): Error {
  if (isErrnoCode(error, "ENOENT")) return new CodexBinaryNotFoundError(error);
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`Codex app-server is unavailable: ${message}`, { cause: error });
}
