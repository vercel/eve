"use client";

import { AlertCircleIcon, ChevronDownIcon, LockIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useChatShell } from "@/app/_components/chat-shell-context";
import { IntegrationsMenu } from "@/components/chat/integrations-menu";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { SetupStatus } from "@/lib/chat/types";

const DRAFT_STORAGE_KEY = "eve-chat-draft";

export function ErrorToast({
  message,
  onDismiss,
}: {
  readonly message: string;
  readonly onDismiss: () => void;
}) {
  return (
    <div
      aria-live="assertive"
      className="fixed top-3 right-3 z-50 flex w-[calc(100vw-1.5rem)] max-w-sm items-start gap-3 rounded-md border border-destructive/30 bg-background/95 p-3 text-sm shadow-lg backdrop-blur sm:top-4 sm:right-4"
      role="alert"
    >
      <AlertCircleIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">Request failed</p>
        <p className="mt-0.5 text-muted-foreground">{message}</p>
      </div>
      <Button
        aria-label="Dismiss error"
        className="-mt-1 -mr-1 text-muted-foreground hover:text-foreground"
        onClick={onDismiss}
        size="icon-xs"
        type="button"
        variant="ghost"
      >
        <XIcon className="size-3.5" />
      </Button>
    </div>
  );
}

/** Returns the message to toast, hiding one the user already dismissed. */
export function useDismissibleError(error: string | null) {
  const [dismissedError, setDismissedError] = useState<string | null>(null);

  useEffect(() => {
    setDismissedError(null);
  }, [error]);

  return {
    dismiss: () => setDismissedError(error),
    toastError: error && dismissedError !== error ? error : null,
  };
}

export function useRestoredDraft(setDraft: (value: string) => void) {
  const { viewer } = useChatShell();

  useEffect(() => {
    if (!viewer) return;

    const restoredDraft = window.sessionStorage.getItem(DRAFT_STORAGE_KEY);

    if (restoredDraft) {
      setDraft(restoredDraft);
      window.sessionStorage.removeItem(DRAFT_STORAGE_KEY);
    }
  }, [setDraft, viewer]);
}

export function ComposerFooterControls({ setupStatus }: { readonly setupStatus: SetupStatus }) {
  const { enabledConnections, setConnectionEnabled } = useChatShell();

  return (
    <div className="flex min-w-0 max-w-full items-center gap-1.5 overflow-hidden">
      <ComposerHint setupStatus={setupStatus} />
      {setupStatus.connectionsAvailable ? (
        <IntegrationsMenu
          enabledConnections={enabledConnections}
          onConnectionEnabledChange={setConnectionEnabled}
          setupStatus={setupStatus}
        />
      ) : null}
    </div>
  );
}

function ComposerHint({ setupStatus }: { readonly setupStatus: SetupStatus }) {
  if (setupStatus.appReady) {
    return null;
  }

  const reason = setupStatus.missing.length
    ? `Finish setup. Missing: ${setupStatus.missing.join(", ")}.`
    : "Finish setup before chatting.";

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className="inline-flex h-8 min-w-0 max-w-full items-center gap-1 rounded-md px-2 text-[15px] text-muted-foreground/50"
          tabIndex={0}
        >
          <LockIcon className="size-3.5 shrink-0" />
          <span className="truncate">Setup required</span>
          <ChevronDownIcon className="size-3.5 shrink-0" />
        </span>
      </TooltipTrigger>
      <TooltipContent side="top">{reason}</TooltipContent>
    </Tooltip>
  );
}

export function NewChatLogo() {
  return (
    <h1 className="flex justify-center">
      <img
        alt="eve"
        className="size-16 select-none invert sm:size-20 md:size-24 dark:invert-0"
        draggable={false}
        src="/eve.svg"
      />
    </h1>
  );
}
