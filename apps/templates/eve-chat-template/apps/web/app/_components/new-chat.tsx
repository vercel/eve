"use client";

import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ComposerFooterControls,
  ErrorToast,
  NewChatLogo,
  useDismissibleError,
  useRestoredDraft,
} from "@/app/_components/chat-chrome";
import { useChatShell } from "@/app/_components/chat-shell-context";
import { ChatComposer } from "@/components/chat/composer";
import { TemplateFooterLinks } from "@/components/chat/template-footer-links";
import { getChatMessageLengthError } from "@/lib/chat/limits";
import { createProvisionalChatId, writePendingChatMessage } from "@/lib/chat/provisional-chat";

export function NewChat() {
  const { requestSignIn, setActiveChatId, setupStatus, viewer } = useChatShell();
  const [clientError, setClientError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const pathname = usePathname();
  const router = useRouter();
  const { dismiss, toastError } = useDismissibleError(clientError);

  useRestoredDraft(setDraft);

  useEffect(() => {
    setActiveChatId(null);
  }, [setActiveChatId]);

  useEffect(() => {
    if (pathname === "/") {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, [pathname]);

  const handleSubmit = useCallback(
    (text: string) => {
      const message = text.trim();

      if (!message || submittingRef.current) {
        return;
      }

      setClientError(null);

      const lengthError = getChatMessageLengthError(message);

      if (lengthError) {
        setClientError(lengthError);
        return;
      }

      if (!setupStatus.appReady) {
        setClientError(
          `Finish setup before chatting.${
            setupStatus.missing.length ? ` Missing: ${setupStatus.missing.join(", ")}.` : ""
          }`,
        );
        return;
      }

      if (!viewer) {
        requestSignIn(message);
        return;
      }

      submittingRef.current = true;
      setSubmitting(true);
      setDraft("");

      const provisionalChatId = createProvisionalChatId();

      if (!writePendingChatMessage(provisionalChatId, message)) {
        submittingRef.current = false;
        setSubmitting(false);
        setDraft(message);
        setClientError("Failed to start chat.");
        return;
      }

      setActiveChatId(provisionalChatId);
      router.push(`/chat/${provisionalChatId}`, { scroll: false });
    },
    [requestSignIn, router, setActiveChatId, setupStatus, viewer],
  );

  if (pathname !== "/") {
    return null;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col pt-14 md:pt-8">
      {toastError ? <ErrorToast message={toastError} onDismiss={dismiss} /> : null}

      <div className="flex min-h-0 flex-1 flex-col justify-between px-4 pt-8 pb-4 sm:px-6 sm:pb-6">
        <div className="flex min-h-0 flex-1 items-center justify-center pb-20 sm:pb-[12vh]">
          <div className="w-full max-w-2xl space-y-5 sm:space-y-7 md:space-y-8">
            <NewChatLogo />
            <ChatComposer
              autoFocus
              disabled={!setupStatus.appReady}
              disabledReason={getHomeComposerDisabledReason(
                setupStatus.appReady,
                setupStatus.missing,
                submitting,
              )}
              footerStart={<ComposerFooterControls setupStatus={setupStatus} />}
              isPreparing={submitting}
              onChange={setDraft}
              onStop={() => {}}
              onSubmit={handleSubmit}
              placeholder="Ask anything..."
              value={draft}
            />
          </div>
        </div>
        <TemplateFooterLinks />
      </div>
    </div>
  );
}

function getHomeComposerDisabledReason(
  appReady: boolean,
  missing: readonly string[],
  submitting: boolean,
) {
  if (!appReady) {
    return `Finish setup before chatting.${missing.length ? ` Missing: ${missing.join(", ")}.` : ""}`;
  }

  return submitting ? "Preparing chat." : undefined;
}
