"use client";

import type { SessionStoreSnapshot, SessionStreamEvent } from "eve/client";
import {
  activeTurn,
  activity,
  openInteractions,
  session as sessionState,
  type Interaction,
} from "eve/events";
import type { EveMessage } from "eve/react";
import { useEveAgent } from "eve/react";
import { ExternalLinkIcon, PlugIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ComposerFooterControls,
  ErrorToast,
  useDismissibleError,
  useRestoredDraft,
} from "@/app/_components/chat-chrome";
import { useChatShell, type EnabledConnections } from "@/app/_components/chat-shell-context";
import {
  ChatConversation,
  ChatConversationContent,
  ChatScrollButton,
} from "@/components/chat/conversation";
import { AgentMessage, type AgentAnswer } from "@/components/chat/message";
import { ChatComposer } from "@/components/chat/composer";
import { Button } from "@/components/ui/button";
import { getChatMessageLengthError } from "@/lib/chat/limits";
import {
  appendClientChatEvent,
  checkClientSendLimit,
  clearClientChatPendingMessage,
  markClientChatPendingMessage,
  saveClientChatSession,
  saveClientChatSnapshot,
} from "@/lib/chat/persistence-client";
import type { ActiveChat } from "@/lib/chat/types";

const THINKING_EXIT_DURATION_MS = 180;

type DraftHandlers = {
  readonly clearDraft: () => void;
  readonly restoreDraft: (value: string) => void;
};

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

function isAbortError(error: unknown) {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * One loaded chat: it streams the eve session, persists everything the browser
 * may later replay, and renders the conversation with its composer.
 */
export function ChatAgent({
  chat,
  chatId,
  onPendingUserMessageSettled,
  pendingUserMessage,
}: {
  readonly chat: ActiveChat;
  readonly chatId: string;
  readonly onPendingUserMessageSettled: (message?: string) => void;
  readonly pendingUserMessage: string | null;
}) {
  const { enabledConnections, requestSignIn, setupStatus, touchChat, viewer } = useChatShell();
  const [clientError, setClientError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [localPendingUserMessage, setLocalPendingUserMessage] = useState<string | null>(null);
  const [skippingAuthorizationKey, setSkippingAuthorizationKey] = useState<string | null>(null);
  const localPendingUserMessageRef = useRef<string | null>(null);
  const eventIndexRef = useRef(chat.events.length);
  const titleRef = useRef(chat.title);
  const resumeStartedRef = useRef(chat.session === undefined);
  const pendingSendRef = useRef(false);
  const sendInFlightRef = useRef(false);
  const persistenceRef = useRef(Promise.resolve());
  const storageMode = setupStatus.storageMode;

  useRestoredDraft(setDraft);

  // Events, cursors, snapshots and pending messages must reach storage in stream order.
  const persist = useCallback((write: () => Promise<void>) => {
    const pending = persistenceRef.current.then(write);
    persistenceRef.current = pending.catch(() => {});
    return pending;
  }, []);

  const persistSnapshot = useCallback(
    async (snapshot: SessionStoreSnapshot) => {
      const { events, session } = snapshot;

      if (!viewer) return;

      try {
        await persist(() => saveClientChatSnapshot(storageMode, { chatId, events, session }));
        touchChat({ id: chatId, title: titleRef.current, updatedAt: new Date().toISOString() });
        onPendingUserMessageSettled();
      } catch (error) {
        setClientError(errorMessage(error, "Failed to save chat."));
      }
    },
    [chatId, onPendingUserMessageSettled, persist, storageMode, touchChat, viewer],
  );

  const agent = useEveAgent({
    initialEvents: chat.events,
    initialSession: chat.session,
    onEvent(event: SessionStreamEvent) {
      if (!viewer) return;

      const eventIndex = eventIndexRef.current;
      eventIndexRef.current += 1;

      void persist(() => appendClientChatEvent(storageMode, { chatId, event, eventIndex })).catch(
        (error) => {
          setClientError(errorMessage(error, "Failed to save stream progress."));
        },
      );
    },
    onSessionChange(session) {
      if (!session?.sessionId || !viewer) return;

      void persist(() => saveClientChatSession(storageMode, { chatId, session })).catch((error) => {
        setClientError(errorMessage(error, "Failed to save session state."));
      });
    },
  });

  const currentActivity = activity(agent.view);
  const isResuming = agent.status === "resuming";
  const pendingAuthorizations = openInteractions(agent.view, { kind: "sign-in" }).map(
    toPendingAuthorization,
  );
  const isWaitingForAuthorization = pendingAuthorizations.length > 0;
  const isBusy =
    isResuming ||
    Boolean(localPendingUserMessage) ||
    (currentActivity.kind !== "waiting-on-interaction" && agent.status === "busy");
  const isDisabled = !setupStatus.appReady || isWaitingForAuthorization || isResuming;
  const disabledReason = isWaitingForAuthorization
    ? `Connect ${pendingAuthorizations[0]?.displayName ?? "the requested service"} to continue this turn, or skip it.`
    : undefined;

  const latestSnapshotRef = useRef<SessionStoreSnapshot>(agent);
  latestSnapshotRef.current = agent;
  // Save phase boundaries, not each progress or optimistic-only update. Commands resolve on
  // acceptance; a pause or completed catch-up is observed through shared state.
  useEffect(() => {
    const snapshot = latestSnapshotRef.current;
    if (
      !resumeStartedRef.current ||
      !snapshot.session ||
      sessionState(snapshot.view).status === "new" ||
      snapshot.status === "resuming"
    )
      return;
    if (
      activity(snapshot.view).kind !== "waiting-on-interaction" &&
      snapshot.status !== "idle" &&
      snapshot.error === undefined
    )
      return;
    void persistSnapshot(snapshot);
  }, [agent.status, currentActivity.kind, persistSnapshot]);

  useEffect(() => {
    if (resumeStartedRef.current || !chat.session?.sessionId || agent.status !== "idle") return;

    resumeStartedRef.current = true;
    void agent.resume().catch((error) => {
      setClientError(errorMessage(error, "Failed to resume stream."));
    });
  }, [agent.resume, agent.status, chat.session?.sessionId]);

  useEffect(() => {
    if (localPendingUserMessage && hasLatestUserMessage(agent.messages, localPendingUserMessage)) {
      localPendingUserMessageRef.current = null;
      setLocalPendingUserMessage(null);
    }
  }, [agent.messages, localPendingUserMessage]);

  const sendMessage = useCallback(
    async (text: string, draftHandlers: DraftHandlers) => {
      const message = text.trim();

      if (!message || isBusy || localPendingUserMessageRef.current) return;

      if (isWaitingForAuthorization) {
        draftHandlers.restoreDraft(message);
        setClientError(disabledReason ?? "Connect the requested service before continuing.");
        return;
      }

      const lengthError = getChatMessageLengthError(message);
      if (lengthError) {
        setClientError(lengthError);
        return;
      }

      setClientError(null);

      if (!setupStatus.appReady) {
        setClientError("Finish setup before chatting.");
        return;
      }

      if (!viewer) {
        requestSignIn(message);
        return;
      }

      if (sendInFlightRef.current) return;
      sendInFlightRef.current = true;
      try {
        let limit: Awaited<ReturnType<typeof checkClientSendLimit>>;
        try {
          limit = await checkClientSendLimit(storageMode, { message });
        } catch (error) {
          pendingSendRef.current = false;
          draftHandlers.restoreDraft(message);
          onPendingUserMessageSettled();
          setClientError(errorMessage(error, "Failed to check the send limit."));
          return;
        }

        if (!limit.allowed) {
          pendingSendRef.current = false;
          draftHandlers.restoreDraft(message);
          onPendingUserMessageSettled();
          setClientError(`${limit.message} Retry in ${limit.retryAfter}s.`);
          return;
        }

        localPendingUserMessageRef.current = message;
        setLocalPendingUserMessage(message);
        draftHandlers.clearDraft();
        onPendingUserMessageSettled(message);

        try {
          await persist(async () => {
            const updated = await markClientChatPendingMessage(storageMode, { chatId, message });
            titleRef.current = updated.title;
            touchChat(updated);
          });
        } catch (error) {
          localPendingUserMessageRef.current = null;
          setLocalPendingUserMessage(null);
          draftHandlers.restoreDraft(message);
          setClientError(errorMessage(error, "Failed to save pending message."));
          return;
        }

        try {
          await agent.send(message, {
            turnPolicy: activeTurn(agent.view) !== undefined ? "steer" : undefined,
            clientContext: createConnectionClientContext(
              enabledConnections,
              setupStatus.connectionsAvailable,
            ),
          });
        } catch (error) {
          if (isAbortError(error)) return;

          void persist(() => clearClientChatPendingMessage(storageMode, chatId)).catch(() => {});
          localPendingUserMessageRef.current = null;
          setLocalPendingUserMessage(null);
          draftHandlers.restoreDraft(message);
          setClientError(errorMessage(error, "Failed to send message."));
        }
      } finally {
        sendInFlightRef.current = false;
      }
    },
    [
      agent,
      chatId,
      disabledReason,
      enabledConnections,
      isBusy,
      isWaitingForAuthorization,
      onPendingUserMessageSettled,
      persist,
      requestSignIn,
      setupStatus.appReady,
      setupStatus.connectionsAvailable,
      storageMode,
      touchChat,
      viewer,
    ],
  );

  // A message handed over from the landing page or the previous route sends itself once.
  useEffect(() => {
    if (pendingSendRef.current || !pendingUserMessage || agent.status !== "idle") return;
    if (isWaitingForAuthorization) return;

    pendingSendRef.current = true;
    void sendMessage(pendingUserMessage, {
      clearDraft: () => setDraft(""),
      restoreDraft: (value) => {
        onPendingUserMessageSettled();
        setDraft(value);
      },
    });
  }, [
    agent.status,
    isWaitingForAuthorization,
    onPendingUserMessageSettled,
    pendingUserMessage,
    sendMessage,
  ]);

  const handleAnswers = useCallback(
    async (responses: readonly AgentAnswer[]) => {
      if (isResuming) return;

      if (!viewer) {
        requestSignIn();
        return;
      }

      const limit = await checkClientSendLimit(storageMode);

      if (!limit.allowed) {
        setClientError(`${limit.message} Retry in ${limit.retryAfter}s.`);
        return;
      }

      try {
        await agent.respond(responses);
      } catch (error) {
        setClientError(errorMessage(error, "Failed to send response."));
      }
    },
    [agent, isResuming, requestSignIn, storageMode, viewer],
  );

  const handleSkipAuthorization = useCallback(
    async (authorization: PendingConnectionAuthorization) => {
      if (!viewer) {
        requestSignIn();
        return;
      }

      setSkippingAuthorizationKey(authorization.key);
      setClientError(null);
      try {
        await agent.cancel();
      } catch (error) {
        setClientError(errorMessage(error, "Failed to skip authorization."));
      } finally {
        setSkippingAuthorizationKey(null);
      }
    },
    [agent.cancel, requestSignIn, viewer],
  );

  const visibleMessages = appendPendingUserMessages(agent.messages, [
    pendingUserMessage ? createPendingUserMessage(chatId, pendingUserMessage) : null,
    localPendingUserMessage
      ? createPendingUserMessage(chatId, localPendingUserMessage, "local-pending-user-message")
      : null,
  ]);
  const isEmpty = visibleMessages.length === 0 && !isBusy && !isWaitingForAuthorization;
  const showThinking =
    !isWaitingForAuthorization &&
    currentActivity.kind !== "waiting-on-interaction" &&
    (Boolean(pendingUserMessage || localPendingUserMessage) || isBusy);
  const thinkingPresence = useThinkingPresence(showThinking);
  const agentError = clientError ?? agent.error?.message ?? null;
  const { dismiss, toastError } = useDismissibleError(agentError);

  const composerDisabled = isDisabled || Boolean(pendingUserMessage);
  const composerDisabledReason =
    disabledReason ??
    (pendingUserMessage
      ? "Sending message."
      : !setupStatus.authReady
        ? `Finish auth setup before chatting.${
            setupStatus.missing.length ? ` Missing: ${setupStatus.missing.join(", ")}.` : ""
          }`
        : isDisabled
          ? "Chat is unavailable."
          : isBusy
            ? "eve is responding."
            : undefined);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {toastError ? <ErrorToast message={toastError} onDismiss={dismiss} /> : null}

      {/* Reserves the floating top bar; the desktop sidebar toggle overlaps it. */}
      <div className="h-12 shrink-0" />
      {isEmpty ? (
        <div className="min-h-0 flex-1" />
      ) : (
        <ChatConversation>
          <ChatConversationContent>
            {visibleMessages.map((message) => (
              <AgentMessage
                canRespond={
                  !isResuming &&
                  !isWaitingForAuthorization &&
                  Boolean(viewer) &&
                  setupStatus.appReady
                }
                key={message.id}
                message={message}
                onAnswers={handleAnswers}
              />
            ))}
            {pendingAuthorizations.map((authorization) => (
              <ConnectionAuthorizationPrompt
                authorization={authorization}
                isSkipping={skippingAuthorizationKey === authorization.key}
                key={authorization.key}
                onSkip={handleSkipAuthorization}
              />
            ))}
            {thinkingPresence.shouldRender ? (
              <ThinkingMessage isVisible={thinkingPresence.isVisible} />
            ) : null}
          </ChatConversationContent>
          <ChatScrollButton />
        </ChatConversation>
      )}

      <div className="shrink-0 pb-4 sm:pb-6">
        <div className="mx-auto w-full max-w-2xl px-4 sm:px-6">
          <ChatComposer
            disabled={composerDisabled}
            disabledReason={composerDisabledReason}
            footerStart={<ComposerFooterControls setupStatus={setupStatus} />}
            isBusy={isBusy}
            onChange={setDraft}
            onStop={() => void agent.cancel()}
            onSubmit={(value) =>
              sendMessage(value, {
                clearDraft: () => setDraft(""),
                restoreDraft: setDraft,
              })
            }
            placeholder="Ask anything..."
            value={draft}
          />
        </div>
      </div>
    </div>
  );
}

type PendingConnectionAuthorization = {
  readonly description: string;
  readonly displayName: string;
  /** The sign-in's interaction id. */
  readonly key: string;
  readonly url?: string;
};

function toPendingAuthorization(interaction: Interaction): PendingConnectionAuthorization {
  const { request } = interaction;
  const challenge = request.signIn;
  const name = challenge?.name ?? request.title ?? "service";
  const displayName = challenge?.displayName ?? name;

  return {
    description:
      challenge?.instructions ?? request.prompt ?? `Connect ${displayName} to let eve continue.`,
    displayName,
    key: interaction.interactionId,
    url: challenge?.url ?? request.link?.url,
  };
}

function ConnectionAuthorizationPrompt({
  authorization,
  isSkipping,
  onSkip,
}: {
  readonly authorization: PendingConnectionAuthorization;
  readonly isSkipping: boolean;
  readonly onSkip: (authorization: PendingConnectionAuthorization) => Promise<void>;
}) {
  return (
    <article aria-live="polite" className="flex w-full justify-start px-3">
      <div className="w-full max-w-md rounded-lg border border-border/70 bg-muted/20 p-3 text-sm shadow-sm">
        <div className="flex gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-background text-muted-foreground">
            <PlugIcon className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="font-medium text-foreground">Connect {authorization.displayName}</p>
            <p className="mt-1 text-muted-foreground">{authorization.description}</p>
            <div className="mt-2.5 flex items-center gap-2">
              {authorization.url ? (
                <Button asChild size="xs" type="button">
                  <a href={authorization.url} rel="noreferrer" target="_blank">
                    Connect
                    <ExternalLinkIcon className="size-3" />
                  </a>
                </Button>
              ) : null}
              <Button
                disabled={isSkipping}
                onClick={() => {
                  void onSkip(authorization);
                }}
                size="xs"
                type="button"
                variant="outline"
              >
                {isSkipping ? "Skipping..." : "Skip"}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}

function appendPendingUserMessages(
  messages: readonly EveMessage[],
  pendingMessages: readonly (EveMessage | null)[],
) {
  let nextMessages = messages;

  for (const pendingMessage of pendingMessages) {
    const pendingText = pendingMessage ? getMessageText(pendingMessage) : null;

    if (!pendingMessage || !pendingText || hasLatestUserMessage(nextMessages, pendingText)) {
      continue;
    }

    nextMessages = [...nextMessages, pendingMessage];
  }

  return nextMessages;
}

function createPendingUserMessage(
  chatId: string,
  text: string,
  idSuffix = "pending-user-message",
): EveMessage {
  return {
    id: `${chatId}:${idSuffix}`,
    metadata: { optimistic: true, status: "submitted" },
    parts: [{ state: "done", text, type: "text" }],
    role: "user",
  };
}

const CONNECTION_LABELS = {
  linear: "Linear",
  notion: "Notion",
  sentry: "Sentry",
} satisfies Record<keyof EnabledConnections, string>;

function createConnectionClientContext(
  enabledConnections: EnabledConnections,
  connectionsAvailable: boolean,
) {
  if (!connectionsAvailable) {
    return "No external connections are configured. Do not search or call connection tools.";
  }

  const entries = Object.entries(CONNECTION_LABELS) as [keyof EnabledConnections, string][];
  const labels = (enabled: boolean) =>
    entries.filter(([key]) => enabledConnections[key] === enabled).map(([, label]) => label);
  const enabled = labels(true);
  const disabled = labels(false);

  if (enabled.length === 0) {
    return "The user has disabled all external connections for this turn. Do not search or call connection tools unless the user enables a connection first.";
  }

  const disabledContext =
    disabled.length > 0
      ? ` Do not use disabled connections unless the user enables them first: ${disabled.join(", ")}.`
      : "";

  return `The user has enabled these external connections for this turn: ${enabled.join(", ")}. Use an enabled connection when it is relevant to the user's request.${disabledContext}`;
}

function useThinkingPresence(active: boolean) {
  const [shouldRender, setShouldRender] = useState(active);
  const [isVisible, setIsVisible] = useState(active);

  useEffect(() => {
    if (active) {
      setShouldRender(true);

      const frame = window.requestAnimationFrame(() => {
        setIsVisible(true);
      });

      return () => {
        window.cancelAnimationFrame(frame);
      };
    }

    setIsVisible(false);

    const timeout = window.setTimeout(() => {
      setShouldRender(false);
    }, THINKING_EXIT_DURATION_MS);

    return () => {
      window.clearTimeout(timeout);
    };
  }, [active]);

  return { isVisible, shouldRender };
}

function ThinkingMessage({ isVisible }: { readonly isVisible: boolean }) {
  return (
    <article
      aria-live={isVisible ? "polite" : "off"}
      className={[
        "flex w-full justify-start overflow-hidden transition-[opacity,transform,max-height] duration-200 ease-out",
        isVisible ? "max-h-8 translate-y-0 opacity-100" : "max-h-0 -translate-y-1 opacity-0",
      ].join(" ")}
      role="status"
    >
      <div className="px-3 text-[15px] font-medium leading-6 text-muted-foreground">
        <span className="shimmer-text">Thinking...</span>
      </div>
    </article>
  );
}

function hasLatestUserMessage(messages: readonly EveMessage[], text: string) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];

    if (message?.role !== "user") {
      continue;
    }

    return getMessageText(message) === text.trim();
  }

  return false;
}

function getMessageText(message: EveMessage) {
  const text = message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();

  return text || null;
}
