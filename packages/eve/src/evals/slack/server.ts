import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { decodeSlackApiBody } from "#evals/slack/api-body.js";
import { EVAL_SLACK_BOT_TOKEN_PREFIX } from "#public/channels/slack/eval-target.js";

const MAX_REQUEST_BYTES = 5 * 1024 * 1024;

export interface EvalSlackFile {
  readonly id: string;
  readonly mimetype: string;
  readonly name: string;
  readonly path: string;
}

export interface EvalSlackMessage {
  readonly ts: string;
  threadTs?: string;
  user: string;
  botId?: string;
  app?: EvalSlackApp;
  text: string;
  markdownText?: string;
  blocks?: readonly unknown[];
  files?: readonly EvalSlackFile[];
  edited?: { readonly user: string; readonly ts: string };
}

export interface EvalSlackApp {
  readonly name: string;
  readonly appId: string;
  readonly botId: string;
}

export function slackAppFields(app: EvalSlackApp | undefined): Record<string, unknown> {
  if (app === undefined) return {};
  return {
    app_id: app.appId,
    bot_id: app.botId,
    bot_profile: { app_id: app.appId, id: app.botId, name: app.name },
  };
}

export interface EvalSlackApiCall {
  readonly method: string;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface EvalSlackWorkspaceState {
  readonly teamId: string;
  readonly botUserId: string;
  readonly users: Readonly<Record<string, string>>;
  readonly channels: Map<string, EvalSlackMessage[]>;
  readonly files: Map<string, EvalSlackFile>;
  readonly calls: EvalSlackApiCall[];
  readonly refused: string[];
}

export interface EvalSlackServer {
  readonly apiBaseUrl: string;
  readonly signingSecret: string;
  nextTs(): string;
  fileUrl(file: EvalSlackFile): string;
  register(workspace: EvalSlackWorkspaceState): void;
  close(): Promise<void>;
}

let active: EvalSlackServer | undefined;

export function activeEvalSlackServer(): EvalSlackServer | undefined {
  return active;
}

export async function startEvalSlackServer(): Promise<EvalSlackServer> {
  const workspaces = new Map<string, EvalSlackWorkspaceState>();
  const tsBase = Math.floor(Date.now() / 1000);
  let sequence = 0;
  const nextTs = () => {
    sequence += 1;
    return `${tsBase}.${String(sequence).padStart(6, "0")}`;
  };

  const server = createServer((request, response) => {
    serve(request, response).catch((error: unknown) => {
      respondJson(response, 500, { error: String(error), ok: false });
    });
  });

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const workspace = workspaces.get(teamOf(request.headers.authorization));
    if (workspace === undefined) {
      respondJson(response, 200, { error: "invalid_auth", ok: false });
      return;
    }
    const [, , ...rest] = url.pathname.split("/");
    if (rest[0] === "files" && rest.length > 1) {
      const file = workspace.files.get(rest[1] ?? "");
      if (file === undefined) {
        respondJson(response, 404, { error: "file_not_found", ok: false });
        return;
      }
      response.writeHead(200, { "content-type": file.mimetype });
      response.end(await readFile(file.path));
      return;
    }
    const method = rest.join("/");
    const decoded = decodeSlackApiBody(
      await readBody(request),
      request.headers["content-type"] ?? null,
    );
    const body: Record<string, unknown> = {
      ...Object.fromEntries(url.searchParams),
      ...(typeof decoded === "object" && decoded),
    };
    workspace.calls.push({ body, method });
    respondJson(response, 200, answer(workspace, method, body, nextTs));
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const handle: EvalSlackServer = {
    apiBaseUrl: `${origin}/api/`,
    signingSecret: randomBytes(24).toString("hex"),
    nextTs,
    fileUrl: (file) => `${origin}/api/files/${file.id}/${encodeURIComponent(file.name)}`,
    register(workspace) {
      workspaces.set(workspace.teamId, workspace);
    },
    async close() {
      if (active === handle) active = undefined;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  active = handle;
  return handle;
}

function teamOf(authorization: string | undefined): string {
  const token = authorization?.replace(/^Bearer\s+/i, "") ?? "";
  return token.startsWith(EVAL_SLACK_BOT_TOKEN_PREFIX)
    ? token.slice(EVAL_SLACK_BOT_TOKEN_PREFIX.length)
    : "";
}

function answer(
  workspace: EvalSlackWorkspaceState,
  method: string,
  body: Record<string, unknown>,
  nextTs: () => string,
): Record<string, unknown> {
  const channel = typeof body.channel === "string" ? body.channel : "";
  const messages = workspace.channels.get(channel) ?? [];
  const bot = { bot_id: `B${workspace.botUserId}`, team_id: workspace.teamId };
  switch (method) {
    case "auth.test":
      return { ...bot, ok: true, user_id: workspace.botUserId };
    case "users.info": {
      const id = String(body.user ?? "");
      const name = workspace.users[id] ?? id;
      return {
        ok: true,
        user: {
          id,
          is_bot: id === workspace.botUserId,
          name,
          profile: { display_name: name, real_name: name },
          real_name: name,
        },
      };
    }
    case "conversations.info":
      return {
        channel: {
          id: channel,
          is_channel: !channel.startsWith("D"),
          is_im: channel.startsWith("D"),
          is_private: channel.startsWith("D") || channel.startsWith("G"),
        },
        ok: true,
      };
    case "conversations.replies": {
      const ts = String(body.ts ?? "");
      const thread = messages.filter((message) => message.ts === ts || message.threadTs === ts);
      return {
        has_more: false,
        messages: thread.map((message) => toSlack(message, ts)),
        ok: true,
      };
    }
    case "conversations.history":
      return {
        has_more: false,
        messages: messages
          .filter((message) => message.threadTs === undefined || message.threadTs === message.ts)
          .map((message) => toSlack(message, undefined))
          .reverse(),
        ok: true,
      };
    case "chat.postMessage": {
      const message: EvalSlackMessage = {
        ...posted(body),
        botId: bot.bot_id,
        threadTs: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
        ts: nextTs(),
        user: workspace.botUserId,
      };
      workspace.channels.set(channel, [...messages, message]);
      return { ...bot, channel, message: toSlack(message, undefined), ok: true, ts: message.ts };
    }
    case "chat.update": {
      const message = messages.find((candidate) => candidate.ts === body.ts);
      if (message === undefined) return { error: "message_not_found", ok: false };
      Object.assign(message, posted(body));
      return { ...bot, channel, ok: true, ts: message.ts };
    }
    case "chat.delete":
      workspace.channels.set(
        channel,
        messages.filter((message) => message.ts !== body.ts),
      );
      return { channel, ok: true, ts: body.ts };
    case "chat.postEphemeral":
      return { message_ts: nextTs(), ok: true };
    case "chat.getPermalink":
      return {
        channel,
        ok: true,
        permalink: `https://slack.invalid/archives/${channel}/p${String(body.message_ts ?? "").replace(".", "")}`,
      };
    case "assistant.threads.setStatus":
      return { ok: true };
    default:
      workspace.refused.push(method);
      return {
        ok: false,
        error: "eve_eval_unsupported_method",
        detail: `The eval Slack workspace does not implement ${method}.`,
      };
  }
}

function posted(
  body: Record<string, unknown>,
): Pick<EvalSlackMessage, "blocks" | "markdownText" | "text"> {
  return {
    blocks: Array.isArray(body.blocks) ? body.blocks : undefined,
    markdownText: typeof body.markdown_text === "string" ? body.markdown_text : undefined,
    text: typeof body.text === "string" ? body.text : "",
  };
}

function toSlack(message: EvalSlackMessage, threadTs: string | undefined): Record<string, unknown> {
  const thread = message.threadTs ?? (threadTs === message.ts ? message.ts : undefined);
  return {
    ...(message.botId !== undefined && { bot_id: message.botId }),
    ...slackAppFields(message.app),
    ...(message.blocks !== undefined && { blocks: message.blocks }),
    ...(message.edited !== undefined && { edited: message.edited }),
    ...(message.files !== undefined && {
      files: message.files.map(slackFile),
    }),
    text: message.markdownText ?? message.text,
    ...(thread !== undefined && { thread_ts: thread }),
    ts: message.ts,
    type: "message",
    user: message.user,
  };
}

export function slackFile(file: EvalSlackFile): Record<string, unknown> {
  const url = active?.fileUrl(file) ?? "";
  return {
    id: file.id,
    mimetype: file.mimetype,
    name: file.name,
    url_private: url,
    url_private_download: url,
  };
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_REQUEST_BYTES) throw new Error("Slack eval request body is too large.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function respondJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) return;
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}
