"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChatAgent } from "@/app/_components/chat-agent";
import {
  ComposerFooterControls,
  ErrorToast,
  useDismissibleError,
} from "@/app/_components/chat-chrome";
import { useChatShell } from "@/app/_components/chat-shell-context";
import { ChatComposer } from "@/components/chat/composer";
import {
  clearPendingChatMessage,
  isProvisionalChatId,
  readPendingChatMessage,
  writePendingChatMessage,
} from "@/lib/chat/provisional-chat";
import { createClientChat, getClientChat } from "@/lib/chat/persistence-client";
import type { ActiveChat } from "@/lib/chat/types";

const DRAFT_STORAGE_KEY = "eve-chat-draft";

/**
 * A chat route: it resolves the chat, finishes a provisional chat's creation,
 * and hands the loaded session to `ChatAgent` together with any message the
 * previous route was still carrying.
 */
export function ChatSession({
  chatId,
  initialChat,
}: {
  readonly chatId: string;
  readonly initialChat: ActiveChat | null;
}) {
  const { setActiveChatId, setupStatus, touchChat, viewer } = useChatShell();
  const [chat, setChat] = useState<ActiveChat | null>(initialChat);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pendingUserMessage, setPendingUserMessage] = useState<string | null>(null);
  const settledPendingMessagesRef = useRef(new Set<string>());
  const mountedRef = useRef(true);
  const provisionalCreateStartedRef = useRef(new Set<string>());
  const isProvisionalChat = isProvisionalChatId(chatId);
  const router = useRouter();
  const { dismiss, toastError } = useDismissibleError(loadError);

  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setActiveChatId(chatId);

    return () => {
      setActiveChatId(null);
    };
  }, [chatId, setActiveChatId]);

  useEffect(() => {
    const stored = readPendingChatMessage(chatId);

    if (stored) {
      setPendingUserMessage((current) => current ?? stored);
    }
  }, [chatId]);

  // A stored pending message means the previous turn never finished, so it resumes.
  useEffect(() => {
    if (!chat) return;

    setPendingUserMessage(
      (current) =>
        current ??
        getRestorablePendingUserMessage(chat.pendingUserMessage, settledPendingMessagesRef.current),
    );

    if (!chat.pendingUserMessage) {
      clearPendingChatMessage(chatId);
    }
  }, [chat, chatId]);

  const handlePendingUserMessageSettled = useCallback(
    (message?: string) => {
      clearPendingChatMessage(chatId);

      if (message) {
        settledPendingMessagesRef.current.add(message);
      }

      setPendingUserMessage((current) => (!message || current === message ? null : current));
    },
    [chatId],
  );

  useEffect(() => {
    if (chat || !isProvisionalChat || !viewer || !setupStatus.appReady) return;

    const pendingMessage = readPendingChatMessage(chatId);

    if (!pendingMessage) {
      setLoadError("Message could not be restored. Start a new chat.");
      return;
    }

    setPendingUserMessage((current) => current ?? pendingMessage);

    if (provisionalCreateStartedRef.current.has(chatId)) {
      return;
    }

    provisionalCreateStartedRef.current.add(chatId);

    void (async () => {
      try {
        const created = await createClientChat(setupStatus.storageMode, {
          pendingUserMessage: pendingMessage,
        });

        if (!mountedRef.current) return;

        writePendingChatMessage(created.id, pendingMessage);
        clearPendingChatMessage(chatId);
        touchChat(created);
        setActiveChatId(created.id);
        router.replace(`/chat/${created.id}`, { scroll: false });
      } catch (error) {
        if (!mountedRef.current) return;

        clearPendingChatMessage(chatId);
        setPendingUserMessage(null);

        try {
          window.sessionStorage.setItem(DRAFT_STORAGE_KEY, pendingMessage);
        } catch {}

        setLoadError(error instanceof Error ? error.message : "Failed to start chat.");
        router.replace("/", { scroll: false });
      }
    })();
  }, [
    chat,
    chatId,
    isProvisionalChat,
    router,
    setActiveChatId,
    setupStatus.appReady,
    setupStatus.storageMode,
    touchChat,
    viewer,
  ]);

  useEffect(() => {
    if (chat || initialChat || isProvisionalChat || !viewer || !setupStatus.appReady) return;

    let cancelled = false;

    void (async () => {
      try {
        const loaded = await getClientChat(setupStatus.storageMode, chatId);

        if (cancelled) return;

        if (!loaded) {
          setLoadError("Chat not found.");
          return;
        }

        setChat(loaded);
        setLoadError(null);
      } catch (error) {
        if (!cancelled) {
          setLoadError(error instanceof Error ? error.message : "Failed to load chat history.");
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    chat,
    chatId,
    initialChat,
    isProvisionalChat,
    setupStatus.appReady,
    setupStatus.storageMode,
    viewer,
  ]);

  if (chat) {
    return (
      <>
        {toastError ? <ErrorToast message={toastError} onDismiss={dismiss} /> : null}
        <ChatAgent
          chat={chat}
          chatId={chatId}
          onPendingUserMessageSettled={handlePendingUserMessageSettled}
          pendingUserMessage={pendingUserMessage}
        />
      </>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {toastError ? <ErrorToast message={toastError} onDismiss={dismiss} /> : null}
      <div className="h-12 shrink-0" />
      <div className="min-h-0 flex-1" />
      <div className="shrink-0 pb-4 sm:pb-6">
        <div className="mx-auto w-full max-w-2xl px-4 sm:px-6">
          <ChatComposer
            disabled
            disabledReason={getLoadingReason(pendingUserMessage, setupStatus.authReady)}
            footerStart={<ComposerFooterControls setupStatus={setupStatus} />}
            onChange={() => {}}
            onStop={() => {}}
            onSubmit={() => {}}
            placeholder="Ask anything..."
            value=""
          />
        </div>
      </div>
    </div>
  );
}

function getLoadingReason(pendingUserMessage: string | null, authReady: boolean) {
  if (pendingUserMessage) {
    return "Sending message.";
  }

  return authReady ? "Chat history is still loading." : "Finish auth setup before chatting.";
}

function getRestorablePendingUserMessage(
  pendingUserMessage: string | null | undefined,
  settledMessages: ReadonlySet<string>,
) {
  if (!pendingUserMessage || settledMessages.has(pendingUserMessage)) {
    return null;
  }

  return pendingUserMessage;
}
