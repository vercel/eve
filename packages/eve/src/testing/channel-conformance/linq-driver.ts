import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

import { linqChannel } from "#channels/linq/index.js";
import {
  type ChannelDriver,
  type PlatformCall,
  type Surface,
  numberedOptions,
  patchGlobalFetch,
  recordingFetch,
  type SentFile,
  serveFile,
} from "#testing/channel-conformance/harness.js";

const API_KEY = "linq-conformance-api-key";
const SIGNING_KEY = Buffer.from("linq-conformance-signing-key");
const SIGNING_SECRET = `whsec_${SIGNING_KEY.toString("base64")}`;
const BASE_URL = "https://linq-conformance.invalid/api/partner";
const CDN_HOST = "cdn.linq-conformance.invalid";
const PERSON = { handle: "+15550100", id: "handle-alice" };
let nextChat = 0;

interface LinqPart {
  readonly type?: string;
  readonly value?: string;
}

interface LinqMessageBody {
  readonly message?: { readonly parts?: readonly LinqPart[] };
  readonly text?: string;
}

const FORWARDED_HTTPS_REQUESTS = new WeakMap<typeof https.request, typeof https.request>();

function patchHttpsRequest(
  build: (forward: typeof https.request) => typeof https.request,
): () => void {
  const current = https.request;
  const forward = FORWARDED_HTTPS_REQUESTS.get(current) ?? current;
  const patched = build(forward);
  FORWARDED_HTTPS_REQUESTS.set(patched, forward);
  https.request = patched;
  return () => {
    if (https.request === patched) https.request = forward;
  };
}

export function linqDriver(surface: Exclude<Surface, "public"> = "shared"): ChannelDriver {
  const group = surface === "shared";
  nextChat += 1;
  const chatId = `linq-conformance-chat-${nextChat}`;
  let messageId = 0;
  let outbound = 0;
  let restoreFetch: (() => void) | undefined;
  let restoreHttpsRequest: (() => void) | undefined;
  const uploads = new Map<string, SentFile>();

  function signedMessage(text: string, files: readonly SentFile[] = []): Request {
    messageId += 1;
    const media = files.map((file, index) => {
      const url = `https://${CDN_HOST}/${chatId}/${messageId}-${index}/${file.name}`;
      uploads.set(url, file);
      return {
        filename: file.name,
        id: `media-${messageId}-${index}`,
        mime_type: file.mediaType,
        size_bytes: file.bytes.length,
        type: "media",
        url,
      };
    });
    const body = JSON.stringify({
      data: {
        chat: { id: chatId, is_group: group },
        direction: "inbound",
        id: `linq-inbound-${messageId}`,
        parts: [{ type: "text", value: text }, ...media],
        sender_handle: { ...PERSON, is_me: false },
      },
      event_type: "message.received",
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const id = `linq-webhook-${messageId}`;
    const signature = createHmac("sha256", SIGNING_KEY)
      .update(`${id}.${timestamp}.${body}`)
      .digest("base64");
    return new Request("https://agent.example.com/eve/v1/linq", {
      body,
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-signature": `v1,${signature}`,
        "webhook-timestamp": String(timestamp),
      },
      method: "POST",
    });
  }

  return {
    name: group ? "linq" : "linq-dm",
    space: group
      ? { id: `linq:${chatId}`, type: "shared" }
      : { id: `linq:${chatId}`, type: "direct", visibility: "private" },
    personId: PERSON.id,
    capabilities: ["attachments", "text-replies"],
    surface,
    createChannel(record) {
      const fakeFetch = recordingFetch(record, async (request) => {
        const url = new URL(request.url);
        if (url.hostname === CDN_HOST) {
          return {
            body: {},
            method: `GET ${url.pathname}`,
            response: serveFile(uploads.get(url.href)),
          };
        }
        const bodyText = await request.text();
        const body = bodyText === "" ? {} : (JSON.parse(bodyText) as { readonly to?: unknown });
        if (Array.isArray(body.to) && body.to.some((to) => to !== PERSON.handle)) {
          return {
            body,
            method: `${request.method} ${url.pathname} (rejected)`,
            response: Response.json({ error: "invalid recipient" }, { status: 400 }),
          };
        }
        outbound += 1;
        const id = `linq-outbound-${outbound}`;
        return {
          body,
          method: `${request.method} ${url.pathname}`,
          response: { chat_id: chatId, id, message: { id } },
        };
      });
      restoreFetch = patchGlobalFetch((forward) => async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if (url.hostname === new URL(BASE_URL).hostname || url.hostname === CDN_HOST) {
          return fakeFetch(input, init);
        }
        return forward(input, init);
      });
      restoreHttpsRequest = patchHttpsRequest(
        (forward) =>
          ((...args: Parameters<typeof https.request>) => {
            const first = args[0];
            const url =
              first instanceof URL
                ? first
                : typeof first === "string"
                  ? (URL.parse(first) ?? undefined)
                  : undefined;
            if (url?.hostname !== CDN_HOST) {
              return forward.apply(https, args);
            }
            const onResponse =
              typeof args[1] === "function"
                ? args[1]
                : typeof args[2] === "function"
                  ? args[2]
                  : undefined;
            const req = Object.assign(new EventEmitter(), {
              destroyed: false,
              destroy() {
                this.destroyed = true;
                return this;
              },
              end() {
                void fakeFetch(url.href)
                  .then(async (response) => {
                    const body = Buffer.from(await response.arrayBuffer());
                    const rawHeaders: string[] = [];
                    response.headers.forEach((value, key) => {
                      rawHeaders.push(key, value);
                    });
                    const res = Object.assign(Readable.from(body.byteLength > 0 ? [body] : []), {
                      complete: true,
                      rawHeaders,
                      statusCode: response.status,
                      statusMessage: response.statusText,
                    }) as IncomingMessage;
                    onResponse?.(res);
                  })
                  .catch((error: Error) => {
                    req.emit("error", error);
                  });
                return this;
              },
            }) as ClientRequest;
            return req;
          }) as typeof https.request,
      );
      return linqChannel({
        baseURL: BASE_URL,
        credentials: { apiKey: API_KEY, signingSecret: SIGNING_SECRET },
      });
    },
    dispose() {
      restoreHttpsRequest?.();
      restoreHttpsRequest = undefined;
      restoreFetch?.();
      restoreFetch = undefined;
    },
    message: (text, _person, files) => signedMessage(text, files),
    findOptions(call, prompt) {
      if (!call.method.endsWith("/messages") || !postedText(call)?.includes(prompt))
        return undefined;
      return numberedOptions(postedText(call)!);
    },
    press() {
      throw new Error("Linq has no pressable HITL controls.");
    },
    postedText,
    shownMessage(call) {
      const text = postedText(call);
      if (text === undefined) return undefined;
      const id = call.method.startsWith("PATCH ")
        ? call.method.split("/").at(-1)!
        : (call.response as { readonly id: string }).id;
      return { id, onlyPerson: false, options: [], text };
    },
  };
}

function postedText(call: PlatformCall): string | undefined {
  const body = call.body as LinqMessageBody;
  if (call.method.startsWith("PATCH ") && call.method.includes("/messages/")) return body.text;
  if (!call.method.endsWith("/messages")) return undefined;
  const parts = body.message?.parts;
  return parts
    ?.filter((part) => part.type === "text")
    .map((part) => part.value ?? "")
    .join("");
}
