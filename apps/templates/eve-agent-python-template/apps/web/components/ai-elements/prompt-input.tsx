"use client";

import { ArrowUpIcon } from "lucide-react";
import type {
  ComponentProps,
  DragEventHandler,
  FormEvent,
  FormEventHandler,
  HTMLAttributes,
  KeyboardEventHandler,
} from "react";
import { useCallback, useState } from "react";

import { InputGroup, InputGroupButton, InputGroupTextarea } from "@/components/ui/input-group";
import { cn } from "@/lib/utils";

// ============================================================================
// Types
// ============================================================================

/**
 * What the composer submits: the textarea's text.
 */
export interface PromptInputMessage {
  text: string;
}

/**
 * Props of the composer form.
 */
export type PromptInputProps = Omit<HTMLAttributes<HTMLFormElement>, "onSubmit"> & {
  onSubmit: (
    message: PromptInputMessage,
    event: FormEvent<HTMLFormElement>,
  ) => void | Promise<void>;
};

// ============================================================================
// Components
// ============================================================================

/**
 * The composer form: submits the textarea's text and clears the box once the send succeeds.
 */
export const PromptInput = ({ className, onSubmit, children, ...props }: PromptInputProps) => {
  // Dropping a file on the form would otherwise open it in the tab.
  const preventFileDrop: DragEventHandler<HTMLFormElement> = (event) => {
    if (event.dataTransfer.types.includes("Files")) {
      event.preventDefault();
    }
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = useCallback(
    async (event) => {
      event.preventDefault();

      const form = event.currentTarget;
      const formData = new FormData(form);
      const text = (formData.get("message") as string) || "";

      // Reset before awaiting, so text typed during a slow send is not lost.
      form.reset();

      try {
        await onSubmit({ text }, event);
      } catch {
        // Keep the reset box; the chat puts the text back for a retry.
      }
    },
    [onSubmit],
  );

  return (
    <form
      className="w-full"
      onDragOver={preventFileDrop}
      onDrop={preventFileDrop}
      onSubmit={handleSubmit}
      {...props}
    >
      <InputGroup
        className={cn(
          "bg-card/80 overflow-hidden rounded-2xl shadow-sm backdrop-blur-md",
          "focus-within:border-foreground! has-[[data-slot=input-group-control]:focus-visible]:border-foreground!",
          className,
        )}
      >
        {children}
      </InputGroup>
    </form>
  );
};

/**
 * Props of the composer textarea.
 */
export type PromptInputTextareaProps = ComponentProps<typeof InputGroupTextarea>;

/**
 * The composer's textarea. Enter submits, Shift+Enter adds a line, and Enter
 * during IME composition confirms the candidate instead of submitting.
 */
export const PromptInputTextarea = ({
  onChange,
  onKeyDown,
  className,
  placeholder = "What would you like to know?",
  ...props
}: PromptInputTextareaProps) => {
  const [isComposing, setIsComposing] = useState(false);

  const handleKeyDown: KeyboardEventHandler<HTMLTextAreaElement> = (event) => {
    onKeyDown?.(event);
    if (event.defaultPrevented || event.key !== "Enter" || event.shiftKey) {
      return;
    }
    if (isComposing || event.nativeEvent.isComposing) {
      return;
    }

    event.preventDefault();
    const form = event.currentTarget.form;
    const submitButton = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submitButton?.disabled === true) {
      return;
    }
    form?.requestSubmit();
  };

  return (
    <InputGroupTextarea
      className={cn("field-sizing-content max-h-48 min-h-18 text-base md:text-sm", className)}
      name="message"
      onChange={onChange}
      onCompositionEnd={() => {
        setIsComposing(false);
      }}
      onCompositionStart={() => {
        setIsComposing(true);
      }}
      onKeyDown={handleKeyDown}
      placeholder={placeholder}
      {...props}
    />
  );
};

/**
 * Props of the composer's submit button.
 */
export type PromptInputSubmitProps = ComponentProps<typeof InputGroupButton>;

/**
 * The composer's submit button.
 */
export const PromptInputSubmit = ({
  className,
  variant = "default",
  size = "icon-sm",
  children,
  ...props
}: PromptInputSubmitProps) => (
  <InputGroupButton
    aria-label="Submit"
    className={cn("absolute right-2.5 bottom-2.5 rounded-full", className)}
    size={size}
    type="submit"
    variant={variant}
    {...props}
  >
    {children ?? <ArrowUpIcon className="size-4" />}
  </InputGroupButton>
);

/**
 * Props of the composer's other buttons.
 */
export type PromptInputButtonProps = ComponentProps<typeof InputGroupButton>;

/**
 * Any other composer button, such as the one that stops a running turn.
 */
export const PromptInputButton = ({
  variant = "ghost",
  className,
  size = "icon-sm",
  ...props
}: PromptInputButtonProps) => (
  <InputGroupButton
    className={cn(
      "rounded-full",
      variant === "outline" && "bg-card hover:bg-card dark:hover:bg-input/30",
      className,
    )}
    size={size}
    type="button"
    variant={variant}
    {...props}
  />
);
