import { defineChannel, WS, type Channel } from "eve/channels";
import { ActionType } from "@microsoft/agent-host-protocol";

import { createReceiveRuntime, createRouteRuntime } from "./adapter.ts";
import { AhpHost, AhpChatRecord, type AhpHostOptions } from "./host.ts";
import type { AhpChannelState } from "./runtime.ts";
import { channelAddress, chatUri } from "./uri.ts";

/** Configuration for the AHP channel: identity advertised on `ahp-root://` and its route. */
export interface AhpChannelConfig {
  readonly provider?: string;
  readonly name?: string;
  readonly description?: string;
  readonly models?: readonly string[];
  readonly version?: string;
  readonly route?: string;
}

/** A proactive target for another channel: the AHP session and, optionally, one of its chats. */
export interface AhpReceiveTarget {
  readonly session: string;
  readonly chat?: string;
  readonly title?: string;
}

/** Channel metadata reported to tools and instrumentation for an AHP-created session. */
export interface AhpChannelMetadata extends Record<string, unknown> {
  readonly ahpSession: string | null;
  readonly ahpChat: string | null;
  readonly provider: string;
}

/** The AHP channel, which serves AHP over a native eve `WS()` route. */
export interface AhpChannel extends Channel<
  AhpChannelState,
  AhpReceiveTarget,
  AhpChannelMetadata
> {}

const DEFAULT_ROUTE = "/eve/v1/ahp";
const EMPTY_STATE: AhpChannelState = { ahpSession: "", ahpChat: "", title: "" };

export function hostOptions(config: AhpChannelConfig): AhpHostOptions {
  return {
    provider: config.provider ?? "eve",
    name: config.name ?? "eve",
    description: config.description ?? "An eve agent",
    models: config.models,
    version: config.version,
  };
}

export function createAhpChannelInternal(
  settings: () => AhpChannelConfig,
  existingHost?: AhpHost,
): { channel: AhpChannel; host: AhpHost } {
  const route = normalizeRoute(settings().route);
  const peers = new Map<string, ReturnType<AhpHost["connect"]>>();
  let host = existingHost;
  const hostOf = (): AhpHost => {
    host ??= new AhpHost(hostOptions(settings()));
    return host;
  };

  const channel = defineChannel<AhpChannelState, void, AhpReceiveTarget, AhpChannelMetadata>({
    state: { ...EMPTY_STATE },
    metadata(state): AhpChannelMetadata {
      return {
        ahpSession: state.ahpSession.length > 0 ? state.ahpSession : null,
        ahpChat: state.ahpChat.length > 0 ? state.ahpChat : null,
        provider: hostOf().provider,
      };
    },
    async receive({ message, target, auth, idempotencyKey }, { from, resolveSession }) {
      const current = hostOf();
      const runtime = createReceiveRuntime({ from, resolveSession });
      const sessionRecord = current.ensureSession({ id: target.session, title: target.title });
      const chatId = target.chat ?? target.session;
      let chat = sessionRecord.chats.get(chatId);
      const address = channelAddress(target.session, chatId);
      if (chat === undefined) {
        const existing = await runtime.resolve(address);
        const ops =
          existing ??
          (await runtime.create(
            address,
            {
              ahpSession: sessionRecord.uri,
              ahpChat: chatUri(chatId),
              title: target.title ?? "Session",
            },
            target.title ?? "Session",
          ));
        chat = new AhpChatRecord(sessionRecord, {
          id: chatId,
          title: target.title ?? "Session",
          uri: chatUri(chatId),
          ops,
          attach: (sessionId) => runtime.attach(sessionId),
        });
        sessionRecord.chats.set(chatId, chat);
        void chat.start();
        current.broadcastAction(sessionRecord.uri, {
          type: ActionType.SessionChatAdded,
          summary: chat.summary(),
        });
        current.summaryChanged(sessionRecord);
      }
      return await from(address).send(textOf(message), {
        auth,
        ...(idempotencyKey !== undefined && { idempotencyKey }),
      });
    },
    routes: [
      WS<AhpChannelState>(route, async (_request, args) => {
        const current = hostOf();
        const config = settings();
        if (config.name === undefined || config.description === undefined) {
          try {
            const described = await args.describe();
            current.setIdentity({
              name: config.name ?? described.name,
              description: config.description ?? described.description,
            });
          } catch {
            void 0;
          }
        }
        const runtime = createRouteRuntime(args);
        return {
          open(peer) {
            peers.set(peer.id, current.connect({ send: (data) => peer.send(data) }, runtime));
          },
          message(peer, incoming) {
            peers.get(peer.id)?.receive(incoming.text());
          },
          close(peer) {
            peers.get(peer.id)?.close();
            peers.delete(peer.id);
          },
          error(peer) {
            peers.get(peer.id)?.close();
            peers.delete(peer.id);
          },
        };
      }),
    ],
  });

  return {
    channel,
    get host() {
      return hostOf();
    },
  };
}

export function normalizeRoute(route: string | undefined): string {
  const value = (route ?? DEFAULT_ROUTE).trim();
  if (!value.startsWith("/") || value.endsWith("/") || value.includes("?") || value.includes("#")) {
    throw new Error(
      'route must be an absolute path without a trailing slash or query string, such as "/eve/v1/ahp"',
    );
  }
  return value;
}

function textOf(
  message: string | readonly { readonly type: string; readonly text?: string }[],
): string {
  if (typeof message === "string") return message;
  return message
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n");
}
