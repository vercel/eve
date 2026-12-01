import type { FileUIPart } from "ai";
import { ArrowUpIcon } from "lucide-react";
import { nanoid } from "nanoid";
import type {
  ClipboardEventHandler,
  ComponentProps,
  DragEventHandler,
  FormEvent,
  FormEventHandler,
  HTMLAttributes,
  KeyboardEventHandler,
} from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  InputGroup,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import { cn } from "@/lib/utils";

const convertBlobUrlToDataUrl = async (url: string): Promise<string | null> => {
  try {
    const response = await fetch(url);
    const blob = await response.blob();
    // oxlint-disable-next-line eslint-plugin-promise(avoid-new)
    return new Promise((resolve) => {
      const reader = new FileReader();
      // oxlint-disable-next-line eslint-plugin-unicorn(prefer-add-event-listener)
      reader.onloadend = () => {
        resolve(reader.result as string);
      };
      // oxlint-disable-next-line eslint-plugin-unicorn(prefer-add-event-listener)
      reader.onerror = () => {
        resolve(null);
      };
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
};

/** An attached file, kept with an id so it can be removed before sending. */
interface Attachment extends FileUIPart {
  id: string;
}

/** The composer's attachments, and the operations on them. */
export interface AttachmentsContext {
  files: Attachment[];
  add: (files: File[] | FileList) => void;
  remove: (id: string) => void;
  clear: () => void;
}

const AttachmentsCtx = createContext<AttachmentsContext | null>(null);

/**
 * The composer's attachments, for buttons that show or clear them.
 *
 * @returns The current attachments and the operations on them.
 */
export const usePromptInputAttachments = (): AttachmentsContext => {
  const context = useContext(AttachmentsCtx);
  if (!context) {
    throw new Error(
      "usePromptInputAttachments must be used within a PromptInput"
    );
  }
  return context;
};

/**
 * What the composer submits: the textarea's text and the attached files.
 */
export interface PromptInputMessage {
  text: string;
  files: FileUIPart[];
}

/**
 * Props of the composer form.
 */
export type PromptInputProps = Omit<
  HTMLAttributes<HTMLFormElement>,
  "onSubmit"
> & {
  onSubmit: (
    message: PromptInputMessage,
    event: FormEvent<HTMLFormElement>
  ) => void | Promise<void>;
};

/**
 * The composer form. It collects the textarea's text and the files dropped or
 * pasted onto it, releases them once the message is sent, and keeps them for a
 * retry when sending fails.
 *
 * @param props - The component props.
 * @returns The composer.
 */
export const PromptInput = ({
  className,
  onSubmit,
  children,
  ...props
}: PromptInputProps) => {
  const [files, setFiles] = useState<Attachment[]>([]);

  const add = useCallback((incoming: File[] | FileList) => {
    const attachments = [...incoming].map((file) => ({
      filename: file.name,
      id: nanoid(),
      mediaType: file.type,
      type: "file" as const,
      url: URL.createObjectURL(file),
    }));
    if (attachments.length > 0) {
      setFiles((previous) => [...previous, ...attachments]);
    }
  }, []);

  const remove = useCallback((id: string) => {
    setFiles((previous) => {
      const removed = previous.find((file) => file.id === id);
      if (removed?.url) {
        URL.revokeObjectURL(removed.url);
      }
      return previous.filter((file) => file.id !== id);
    });
  }, []);

  const clear = useCallback(() => {
    setFiles((previous) => {
      for (const file of previous) {
        if (file.url) {
          URL.revokeObjectURL(file.url);
        }
      }
      return [];
    });
  }, []);

  // Keep a ref to the files for cleanup on unmount, which avoids a stale closure.
  const filesRef = useRef(files);

  useEffect(() => {
    filesRef.current = files;
  }, [files]);

  useEffect(
    () => () => {
      for (const file of filesRef.current) {
        if (file.url) {
          URL.revokeObjectURL(file.url);
        }
      }
    },
    []
  );

  const attachments = useMemo(
    () => ({ add, clear, files, remove }),
    [add, clear, files, remove]
  );

  const handleDragOver: DragEventHandler<HTMLFormElement> = (event) => {
    if (event.dataTransfer.types.includes("Files")) {
      event.preventDefault();
    }
  };

  const handleDrop: DragEventHandler<HTMLFormElement> = (event) => {
    if (!event.dataTransfer.types.includes("Files")) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer.files.length > 0) {
      add(event.dataTransfer.files);
    }
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = useCallback(
    async (event) => {
      event.preventDefault();

      const form = event.currentTarget;
      const text = (new FormData(form).get("message") as string) || "";

      // Reset before awaiting, so text typed during a slow upload is not lost.
      form.reset();

      try {
        const converted = await Promise.all(
          files.map(async ({ id: _id, ...file }) =>
            file.url?.startsWith("blob:")
              ? {
                  ...file,
                  url: (await convertBlobUrlToDataUrl(file.url)) ?? file.url,
                }
              : file
          )
        );
        await onSubmit({ files: converted, text }, event);
        clear();
      } catch {
        // Keep the attachments so the visitor can retry.
      }
    },
    [clear, files, onSubmit]
  );

  return (
    <AttachmentsCtx.Provider value={attachments}>
      <form
        className="w-full"
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        onSubmit={handleSubmit}
        {...props}
      >
        <InputGroup
          className={cn(
            "bg-card/80 overflow-hidden rounded-2xl shadow-sm backdrop-blur-md",
            "focus-within:border-foreground! has-[[data-slot=input-group-control]:focus-visible]:border-foreground!",
            className
          )}
        >
          {children}
        </InputGroup>
      </form>
    </AttachmentsCtx.Provider>
  );
};

/**
 * Props of the composer textarea.
 */
export type PromptInputTextareaProps = ComponentProps<
  typeof InputGroupTextarea
>;

/**
 * The composer's textarea. Enter submits, Shift+Enter adds a line, Enter during
 * IME composition confirms the candidate, pasted files become attachments, and
 * Backspace on an empty box removes the last one.
 *
 * @param props - The component props.
 * @returns The textarea.
 */
export const PromptInputTextarea = ({
  onChange,
  onKeyDown,
  className,
  placeholder = "What would you like to know?",
  ...props
}: PromptInputTextareaProps) => {
  const attachments = usePromptInputAttachments();
  const [isComposing, setIsComposing] = useState(false);

  const handleKeyDown: KeyboardEventHandler<HTMLTextAreaElement> = (event) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) {
      return;
    }

    if (event.key === "Enter") {
      if (event.shiftKey || isComposing || event.nativeEvent.isComposing) {
        return;
      }
      event.preventDefault();

      const form = event.currentTarget.form;
      const submitButton = form?.querySelector<HTMLButtonElement>(
        'button[type="submit"]'
      );
      if (submitButton?.disabled === true) {
        return;
      }
      form?.requestSubmit();
      return;
    }

    if (
      event.key === "Backspace" &&
      event.currentTarget.value === "" &&
      attachments.files.length > 0
    ) {
      event.preventDefault();
      const lastAttachment = attachments.files.at(-1);
      if (lastAttachment) {
        attachments.remove(lastAttachment.id);
      }
    }
  };

  const handlePaste: ClipboardEventHandler<HTMLTextAreaElement> = (event) => {
    const items = event.clipboardData?.items;
    if (!items) {
      return;
    }

    const files: File[] = [];
    for (const item of items) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) {
          files.push(file);
        }
      }
    }

    if (files.length > 0) {
      event.preventDefault();
      attachments.add(files);
    }
  };

  return (
    <InputGroupTextarea
      className={cn(
        "field-sizing-content max-h-48 min-h-18 text-base md:text-sm",
        className
      )}
      name="message"
      onChange={onChange}
      onCompositionEnd={() => {
        setIsComposing(false);
      }}
      onCompositionStart={() => {
        setIsComposing(true);
      }}
      onKeyDown={handleKeyDown}
      onPaste={handlePaste}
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
 *
 * @param props - The component props.
 * @returns The submit button.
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
 *
 * @param props - The component props.
 * @returns The button.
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
      className
    )}
    size={size}
    type="button"
    variant={variant}
    {...props}
  />
);
