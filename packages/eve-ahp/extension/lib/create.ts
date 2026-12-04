import { defineChannel, WS, type Channel } from "eve/channels";
import { routeAuth, type AuthFn, type AuthResult } from "eve/channels/auth";
import { ActionType } from "@microsoft/agent-host-protocol";

import { openInteractions } from "eve/events";

import { createReceiveRuntime, createRouteRuntime } from "./adapter.ts";
import { AhpHost, AhpChatRecord, type AhpHostOptions } from "./host.ts";
import {
  principalKeyOf,
  type AhpAllowedPrincipalsPolicy,
  type AhpPrincipal,
  type AhpPrincipalProfile,
} from "./multiplayer.ts";
import type { AhpChannelState } from "./runtime.ts";
import { channelAddress, chatUri } from "./uri.ts";

export { principalKeyOf } from "./multiplayer.ts";

/** Configuration for the AHP channel: who may connect, identity advertised on `ahp-root://`, and its route. */
export interface AhpChannelConfig {
  /**
   * Who may open the AHP WebSocket: an eve route-auth policy. Each AHP principal sees only the
   * sessions it created or that another channel addressed to it. Use `none()` for explicit public
   * access; without an `auth` policy every upgrade is rejected.
   */
  readonly auth?: AuthFn<Request> | readonly AuthFn<Request>[];
  /**
   * Completes an AHP `authenticate` request for a resource that needs eve connector sign-in. eve
   * settles connector sign-in through the connection's OAuth callback, so without this callback an
   * `authenticate` request is answered with `AuthRequired`.
   */
  readonly onAuthenticate?: (input: {
    readonly resource: string;
    readonly token: string;
    readonly auth?: AuthResult | null;
    readonly principal?: AhpPrincipal;
  }) => void | Promise<void>;
  /**
   * Maps a verified `AuthResult` to the namespace whose sessions it shares. Defaults to the single
   * connecting principal, keeping every user isolated. Return a value derived from verified auth
   * attributes (such as a workspace or room ID) to share sessions among that namespace's members.
   */
  readonly sessionNamespace?: (auth: AuthResult) => string;
  /** Adds presentation fields to the server-derived principal for a verified `AuthResult`. */
  readonly principalProfile?: (auth: AuthResult) => AhpPrincipalProfile;
  /** Narrows which principals may approve or answer a pending interaction in a shared session. */
  readonly allowedPrincipals?: AhpAllowedPrincipalsPolicy;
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
    ...(config.onAuthenticate !== undefined && { onAuthenticate: config.onAuthenticate }),
    ...(config.sessionNamespace !== undefined && { sessionNamespace: config.sessionNamespace }),
    ...(config.principalProfile !== undefined && { principalProfile: config.principalProfile }),
    ...(config.allowedPrincipals !== undefined && {
      allowedPrincipals: config.allowedPrincipals,
    }),
  };
}

export function createAhpChannelInternal(
  settings: () => AhpChannelConfig,
  existingHost?: AhpHost,
): { channel: AhpChannel; host: AhpHost } {
  const read = (): AhpChannelConfig => {
    try {
      return settings();
    } catch {
      return {};
    }
  };
  const route = normalizeRoute(read().route);
  const peers = new Map<string, ReturnType<AhpHost["connect"]>>();
  let host = existingHost;
  const hostOf = (): AhpHost => {
    host ??= new AhpHost(hostOptions(read()));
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
      const namespace = current.namespaceOf(auth ?? null);
      const runtime = createReceiveRuntime({ from, resolveSession });
      const sessionRecord = current.ensureSession(namespace, {
        id: target.session,
        title: target.title,
      });
      const chatId = target.chat ?? target.session;
      let chat = sessionRecord.chats.get(chatId);
      const address = channelAddress(namespace, chatId);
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
            auth ?? null,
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
        current.broadcastAction(namespace, sessionRecord.uri, {
          type: ActionType.SessionChatAdded,
          summary: chat.summary(),
        });
        current.summaryChanged(sessionRecord);
      }
      current.establishChat(namespace, chatId, sessionRecord.id);
      await chat.tracker.ready;
      const principal = auth == null ? undefined : current.principalFor(auth);
      const blocked = openInteractions(chat.tracker.view).some((interaction) => {
        if (interaction.request.kind === "sign-in") return false;
        const allowed = chat.tracker.allowedFor(interaction) ?? [];
        if (allowed.length === 0) return current.sessionNamespace !== undefined;
        return principal === undefined || !allowed.includes(principal.id);
      });
      if (blocked) {
        throw new Error(
          "Only a principal allowed to answer the pending interaction may send to this chat.",
        );
      }
      return await from(address).send(textOf(message), {
        auth,
        ...(idempotencyKey !== undefined && { idempotencyKey }),
      });
    },
    routes: [
      WS<AhpChannelState>(route, async (_request, args) => {
        const current = hostOf();
        const config = read();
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
        const authPolicy = config.auth ?? [];
        return {
          async upgrade(request) {
            const auth = await routeAuth(request, authPolicy);
            if (auth instanceof Response) return auth;
            return { context: { auth, principalKey: principalKeyOf(auth) } };
          },
          open(peer) {
            const context = peer.context as {
              readonly auth?: AuthResult;
              readonly principalKey?: string;
            };
            if (context.auth === undefined || context.principalKey === undefined) {
              peer.close(1008, "Unauthorized");
              return;
            }
            peers.set(
              peer.id,
              current.connect(
                { send: (data) => peer.send(data) },
                createRouteRuntime(args),
                context.principalKey,
                context.auth,
              ),
            );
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
