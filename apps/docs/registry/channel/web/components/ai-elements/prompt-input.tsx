"use client";

import { InputGroup, InputGroupButton, InputGroupTextarea } from "@/components/ui/input-group";
import { cn } from "@/lib/utils";
import type { FileUIPart } from "ai";
import { ArrowUpIcon } from "lucide-react";
import type {
  ChangeEventHandler,
  ClipboardEventHandler,
  ComponentProps,
  FormEvent,
  FormEventHandler,
  HTMLAttributes,
  KeyboardEventHandler,
} from "react";
import {
  Children,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

type Attachment = FileUIPart & { id: string };

interface AttachmentsContext {
  files: Attachment[];
  add: (files: File[] | FileList) => void;
  remove: (id: string) => void;
  clear: () => void;
}

const AttachmentsContext = createContext<AttachmentsContext | null>(null);

export const usePromptInputAttachments = () => {
  const context = useContext(AttachmentsContext);
  if (!context) throw new Error("usePromptInputAttachments must be used within a PromptInput");
  return context;
};

export interface PromptInputMessage {
  text: string;
  files: FileUIPart[];
}

type PromptInputProps = Omit<HTMLAttributes<HTMLFormElement>, "onSubmit" | "onError"> & {
  onSubmit: (
    message: PromptInputMessage,
    event: FormEvent<HTMLFormElement>,
  ) => void | Promise<void>;
};

const toDataUrl = async (url: string): Promise<string | null> => {
  try {
    const blob = await (await fetch(url)).blob();
    // oxlint-disable-next-line eslint-plugin-promise(avoid-new)
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result as string);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
};

const attachmentId = () =>
  typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);

/** The composer form: text, pasted or dropped files, and Enter to submit. */
export const PromptInput = ({ className, onSubmit, children, ...props }: PromptInputProps) => {
  const formRef = useRef<HTMLFormElement | null>(null);
  const [files, setFiles] = useState<Attachment[]>([]);

  const add = useCallback((incoming: File[] | FileList) => {
    const added = [...incoming].map((file) => ({
      filename: file.name,
      id: attachmentId(),
      mediaType: file.type,
      type: "file" as const,
      url: URL.createObjectURL(file),
    }));
    setFiles((previous) => [...previous, ...added]);
  }, []);

  const remove = useCallback(
    (id: string) =>
      setFiles((previous) => {
        const found = previous.find((file) => file.id === id);
        if (found?.url) URL.revokeObjectURL(found.url);
        return previous.filter((file) => file.id !== id);
      }),
    [],
  );

  const clear = useCallback(
    () =>
      setFiles((previous) => {
        for (const file of previous) if (file.url) URL.revokeObjectURL(file.url);
        return [];
      }),
    [],
  );

  const filesRef = useRef(files);
  useEffect(() => {
    filesRef.current = files;
  }, [files]);

  useEffect(() => {
    const form = formRef.current;
    if (!form) return;
    const onDragOver = (event: DragEvent) => {
      if (event.dataTransfer?.types?.includes("Files")) event.preventDefault();
    };
    const onDrop = (event: DragEvent) => {
      if (event.dataTransfer?.types?.includes("Files")) event.preventDefault();
      if (event.dataTransfer?.files.length) add(event.dataTransfer.files);
    };
    form.addEventListener("dragover", onDragOver);
    form.addEventListener("drop", onDrop);
    return () => {
      form.removeEventListener("dragover", onDragOver);
      form.removeEventListener("drop", onDrop);
    };
  }, [add]);

  useEffect(
    () => () => {
      for (const file of filesRef.current) if (file.url) URL.revokeObjectURL(file.url);
    },
    [],
  );

  const handleChange: ChangeEventHandler<HTMLInputElement> = useCallback(
    (event) => {
      if (event.currentTarget.files) add(event.currentTarget.files);
      // Reset so the same file can be selected again after removal.
      event.currentTarget.value = "";
    },
    [add],
  );

  const attachments = useMemo(() => ({ add, clear, files, remove }), [add, clear, files, remove]);

  const handleSubmit: FormEventHandler<HTMLFormElement> = useCallback(
    async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const text = (new FormData(form).get("message") as string) || "";
      // Capture and reset before conversion so text typed while it runs isn't lost.
      form.reset();
      try {
        const converted = await Promise.all(
          files.map(async ({ id: _id, ...file }) => {
            if (!file.url?.startsWith("blob:")) return file;
            return { ...file, url: (await toDataUrl(file.url)) ?? file.url };
          }),
        );
        await onSubmit({ files: converted, text }, event);
        clear();
      } catch {
        // Keep attachments available for a retry.
      }
    },
    [files, onSubmit, clear],
  );

  return (
    <AttachmentsContext.Provider value={attachments}>
      <input
        aria-label="Upload files"
        className="hidden"
        multiple
        onChange={handleChange}
        title="Upload files"
        type="file"
      />
      <form className="w-full" onSubmit={handleSubmit} ref={formRef} {...props}>
        <InputGroup
          className={cn(
            "overflow-hidden rounded-2xl bg-card/80 shadow-sm backdrop-blur-md",
            "focus-within:border-foreground! has-[[data-slot=input-group-control]:focus-visible]:border-foreground!",
            className,
          )}
        >
          {children}
        </InputGroup>
      </form>
    </AttachmentsContext.Provider>
  );
};

export const PromptInputTextarea = ({
  onChange,
  onKeyDown,
  className,
  placeholder = "What would you like to know?",
  ...props
}: ComponentProps<typeof InputGroupTextarea>) => {
  const attachments = usePromptInputAttachments();
  const [isComposing, setIsComposing] = useState(false);

  const handleKeyDown: KeyboardEventHandler<HTMLTextAreaElement> = useCallback(
    (event) => {
      onKeyDown?.(event);
      if (event.defaultPrevented) return;
      if (event.key === "Enter") {
        if (isComposing || event.nativeEvent.isComposing || event.shiftKey) return;
        event.preventDefault();
        const submit = event.currentTarget.form?.querySelector('button[type="submit"]');
        if (submit instanceof HTMLButtonElement && submit.disabled) return;
        event.currentTarget.form?.requestSubmit();
      }
      if (
        event.key === "Backspace" &&
        event.currentTarget.value === "" &&
        attachments.files.length > 0
      ) {
        event.preventDefault();
        const last = attachments.files.at(-1);
        if (last) attachments.remove(last.id);
      }
    },
    [onKeyDown, isComposing, attachments],
  );

  const handlePaste: ClipboardEventHandler<HTMLTextAreaElement> = useCallback(
    (event) => {
      const pasted = [...(event.clipboardData?.items ?? [])].flatMap((item) => {
        const file = item.kind === "file" ? item.getAsFile() : null;
        return file ? [file] : [];
      });
      if (pasted.length > 0) {
        event.preventDefault();
        attachments.add(pasted);
      }
    },
    [attachments],
  );

  return (
    <InputGroupTextarea
      className={cn("field-sizing-content max-h-48 min-h-18 text-base md:text-sm", className)}
      name="message"
      onCompositionEnd={() => setIsComposing(false)}
      onCompositionStart={() => setIsComposing(true)}
      onKeyDown={handleKeyDown}
      onPaste={handlePaste}
      placeholder={placeholder}
      {...props}
      onChange={onChange}
    />
  );
};

export const PromptInputButton = ({
  variant = "ghost",
  className,
  size,
  ...props
}: ComponentProps<typeof InputGroupButton>) => (
  <InputGroupButton
    className={cn(
      "rounded-full",
      variant === "outline" && "bg-card hover:bg-card dark:hover:bg-input/30",
      className,
    )}
    size={size ?? (Children.count(props.children) > 1 ? "sm" : "icon-sm")}
    type="button"
    variant={variant}
    {...props}
  />
);

export const PromptInputSubmit = ({
  className,
  variant = "default",
  size = "icon-sm",
  children,
  ...props
}: ComponentProps<typeof InputGroupButton>) => (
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
