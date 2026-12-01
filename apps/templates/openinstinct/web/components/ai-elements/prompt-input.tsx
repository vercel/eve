"use client";

import { Button, type ButtonProps } from "@web/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupTextarea,
} from "@web/components/ui/input-group";
import { Spinner } from "@web/components/ui/spinner";
import { cn } from "@web/components/class-names";
import type { ChatStatus, FileUIPart } from "ai";
import { CornerDownLeftIcon, SquareIcon, XIcon } from "lucide-react";
import { LazyMotion, domMax, m, useReducedMotion } from "motion/react";
import type {
  ChangeEvent,
  ClipboardEvent,
  ComponentProps,
  DragEvent,
  HTMLAttributes,
  KeyboardEvent,
  SubmitEvent,
} from "react";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

const MotionInputGroup = m.create(InputGroup);
const promptInputLayoutTransition = {
  duration: 0.2,
  ease: [0.22, 1, 0.36, 1] as const,
};

async function blobUrlToDataUrl(url: string): Promise<string | null> {
  try {
    const response = await fetch(url);
    const blob = await response.blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.addEventListener(
        "loadend",
        () => {
          resolve(typeof reader.result === "string" ? reader.result : null);
        },
        { once: true }
      );
      reader.addEventListener(
        "error",
        () => {
          resolve(null);
        },
        { once: true }
      );
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

interface PromptInputContextValue {
  animateLayout: boolean;
  compact: boolean;
  expanded: boolean;
  hasFiles: boolean;
  setTextareaExpanded: (expanded: boolean) => void;
  addFiles: (files: File[] | FileList) => void;
  removeLastFile: () => void;
}

const PromptInputContext = createContext<PromptInputContextValue | null>(null);

function usePromptInput() {
  const context = useContext(PromptInputContext);
  if (!context) {
    throw new Error("PromptInput components must be used within a PromptInput");
  }
  return context;
}

export interface PromptInputMessage {
  text: string;
  files: FileUIPart[];
}

export type PromptInputProps = Omit<
  HTMLAttributes<HTMLFormElement>,
  "onSubmit"
> & {
  /** Keep a single-line draft and the footer controls on one row. */
  compact?: boolean;
  onSubmit: (
    message: PromptInputMessage,
    event: SubmitEvent<HTMLFormElement>
  ) => void | Promise<void>;
};

const handleDragOver = (event: DragEvent<HTMLFormElement>) => {
  if (event.dataTransfer.types.includes("Files")) {
    event.preventDefault();
  }
};

export const PromptInput = ({
  className,
  compact = false,
  onSubmit,
  children,
  ...props
}: PromptInputProps) => {
  const [files, setFiles] = useState<FileUIPart[]>([]);
  const shouldReduceMotion = useReducedMotion();
  const [textareaExpanded, setTextareaExpanded] = useState(false);
  const animateLayout = compact && !shouldReduceMotion;
  const hasFiles = files.length > 0;
  const expanded = compact && (textareaExpanded || hasFiles);

  const filesRef = useRef(files);
  useEffect(() => {
    filesRef.current = files;
  }, [files]);
  useEffect(
    () => () => {
      for (const file of filesRef.current) {
        URL.revokeObjectURL(file.url);
      }
    },
    []
  );

  const context = useMemo<PromptInputContextValue>(
    () => ({
      addFiles: (incoming) => {
        setFiles((previous) => [
          ...previous,
          ...[...incoming].map((file) => ({
            filename: file.name,
            mediaType: file.type,
            type: "file" as const,
            url: URL.createObjectURL(file),
          })),
        ]);
      },
      animateLayout,
      compact,
      expanded,
      hasFiles,
      removeLastFile: () => {
        setFiles((previous) => {
          const last = previous.at(-1);
          if (last) {
            URL.revokeObjectURL(last.url);
          }
          return previous.slice(0, -1);
        });
      },
      setTextareaExpanded,
    }),
    [animateLayout, compact, expanded, hasFiles]
  );

  const handleDrop = (event: DragEvent<HTMLFormElement>) => {
    if (event.dataTransfer.types.includes("Files")) {
      event.preventDefault();
    }
    if (event.dataTransfer.files.length > 0) {
      context.addFiles(event.dataTransfer.files);
    }
  };

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();

    const form = event.currentTarget;
    const message = new FormData(form).get("message");
    const text = typeof message === "string" ? message : "";

    // Reset immediately so input typed during the async blob conversion is kept.
    form.reset();

    try {
      const convertedFiles = await Promise.all(
        files.map(async (file) => {
          if (!file.url.startsWith("blob:")) {
            return file;
          }
          const dataUrl = await blobUrlToDataUrl(file.url);
          return { ...file, url: dataUrl ?? file.url };
        })
      );

      await onSubmit({ files: convertedFiles, text }, event);

      for (const file of files) {
        URL.revokeObjectURL(file.url);
      }
      setFiles([]);
    } catch {
      // Keep the attachments so the user can retry.
    }
  };

  return (
    <form
      className={cn("w-full", className)}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      onSubmit={(event) => {
        void handleSubmit(event);
      }}
      {...props}
    >
      <LazyMotion features={domMax}>
        <PromptInputContext.Provider value={context}>
          <MotionInputGroup
            className={cn(
              "overflow-hidden",
              compact && "grid! items-center",
              compact &&
                (expanded ? "grid-cols-1" : "grid-cols-[minmax(0,1fr)_auto]")
            )}
            data-compact={compact || undefined}
            data-expanded={expanded || undefined}
            layout={animateLayout}
            transition={{ layout: promptInputLayoutTransition }}
          >
            {children}
          </MotionInputGroup>
        </PromptInputContext.Provider>
      </LazyMotion>
    </form>
  );
};

export const PromptInputBody = ({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("contents", className)} {...props} />
);

export const PromptInputTextarea = ({
  onChange,
  onKeyDown,
  className,
  placeholder = "What would you like to know?",
  ...props
}: Omit<ComponentProps<typeof InputGroupTextarea>, "ref">) => {
  const {
    addFiles,
    animateLayout,
    compact,
    hasFiles,
    removeLastFile,
    setTextareaExpanded,
  } = usePromptInput();
  const [isComposing, setIsComposing] = useState(false);
  const [measurementValue, setMeasurementValue] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const measurementRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const textarea = textareaRef.current;
    const form = textarea?.form;
    if (!(textarea && form)) {
      return undefined;
    }

    const handleReset = () => {
      queueMicrotask(() => {
        setMeasurementValue(textarea.value);
      });
    };
    form.addEventListener("reset", handleReset);
    return () => {
      form.removeEventListener("reset", handleReset);
    };
  }, []);

  useLayoutEffect(() => {
    if (!compact) {
      return undefined;
    }

    const textarea = textareaRef.current;
    const measurement = measurementRef.current;
    const inputGroup = textarea?.closest<HTMLElement>(
      '[data-slot="input-group"]'
    );
    const footer = inputGroup?.querySelector<HTMLElement>(
      "[data-prompt-input-footer]"
    );
    if (!(textarea && measurement && inputGroup && footer)) {
      return undefined;
    }

    const measure = () => {
      if (measurementValue.includes("\n")) {
        setTextareaExpanded(true);
        return;
      }

      const textareaStyle = getComputedStyle(textarea);
      measurement.style.fontFamily = textareaStyle.fontFamily;
      measurement.style.fontSize = textareaStyle.fontSize;
      measurement.style.fontStretch = textareaStyle.fontStretch;
      measurement.style.fontStyle = textareaStyle.fontStyle;
      measurement.style.fontWeight = textareaStyle.fontWeight;
      measurement.style.letterSpacing = textareaStyle.letterSpacing;
      measurement.style.textTransform = textareaStyle.textTransform;

      const footerStyle = getComputedStyle(footer);
      const footerChildren = [...footer.children].filter(
        (child): child is HTMLElement =>
          child instanceof HTMLElement &&
          getComputedStyle(child).display !== "none"
      );
      const gap = Number.parseFloat(footerStyle.columnGap) || 0;
      const footerWidth =
        (Number.parseFloat(footerStyle.paddingLeft) || 0) +
        (Number.parseFloat(footerStyle.paddingRight) || 0) +
        footerChildren.reduce(
          (width, child) => width + child.getBoundingClientRect().width,
          0
        ) +
        Math.max(0, footerChildren.length - 1) * gap;
      const availableWidth =
        inputGroup.clientWidth -
        footerWidth -
        (Number.parseFloat(textareaStyle.paddingLeft) || 0) -
        (Number.parseFloat(textareaStyle.paddingRight) || 0);

      setTextareaExpanded(
        measurement.getBoundingClientRect().width > availableWidth
      );
    };

    measure();
    if (typeof ResizeObserver === "undefined") {
      return undefined;
    }

    const observer = new ResizeObserver(measure);
    observer.observe(inputGroup);
    observer.observe(footer);
    return () => {
      observer.disconnect();
    };
  }, [compact, measurementValue, setTextareaExpanded]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) {
      return;
    }

    if (event.key === "Enter") {
      if (isComposing || event.nativeEvent.isComposing || event.shiftKey) {
        return;
      }
      event.preventDefault();

      const { form } = event.currentTarget;
      const submitButton = form?.querySelector<HTMLButtonElement>(
        'button[type="submit"]'
      );
      if (submitButton?.disabled) {
        return;
      }
      form?.requestSubmit();
    }

    if (
      event.key === "Backspace" &&
      event.currentTarget.value === "" &&
      hasFiles
    ) {
      event.preventDefault();
      removeLastFile();
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles = [...event.clipboardData.items]
      .filter((item) => item.kind === "file")
      .flatMap((item) => item.getAsFile() ?? []);

    if (pastedFiles.length > 0) {
      event.preventDefault();
      addFiles(pastedFiles);
    }
  };

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    setMeasurementValue(event.currentTarget.value);
    onChange?.(event);
  };

  const textarea = (
    <InputGroupTextarea
      className={cn("field-sizing-content max-h-48 min-h-16", className)}
      name="message"
      onChange={handleChange}
      onCompositionEnd={() => {
        setIsComposing(false);
      }}
      onCompositionStart={() => {
        setIsComposing(true);
      }}
      onKeyDown={handleKeyDown}
      onPaste={handlePaste}
      placeholder={placeholder}
      ref={textareaRef}
      {...props}
    />
  );

  if (!compact) {
    return textarea;
  }

  return (
    <>
      <m.div
        className="min-w-0"
        layout={animateLayout ? "position" : false}
        transition={{ layout: promptInputLayoutTransition }}
      >
        {textarea}
      </m.div>
      <span
        aria-hidden="true"
        className="pointer-events-none invisible fixed top-0 left-0 w-max whitespace-pre"
        ref={measurementRef}
      >
        {measurementValue}
      </span>
    </>
  );
};

export const PromptInputFooter = ({
  className,
  ...props
}: Omit<ComponentProps<typeof InputGroupAddon>, "align">) => {
  const layout = useContext(PromptInputContext);

  return (
    <InputGroupAddon
      align="block-end"
      className={cn(
        "justify-between gap-1",
        layout?.compact && "px-1.5!",
        layout?.compact &&
          !layout.expanded &&
          "col-start-2 row-start-1 w-auto! justify-end pb-1.5!",
        className
      )}
      data-prompt-input-footer=""
      {...props}
    />
  );
};

export const PromptInputTools = ({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn("flex min-w-0 items-center gap-1", className)}
    {...props}
  />
);

export type PromptInputSubmitProps = Omit<ButtonProps, "children"> & {
  status?: ChatStatus;
  onStop?: () => void;
};

export const PromptInputSubmit = ({
  className,
  status,
  onStop,
  onClick,
  ...props
}: PromptInputSubmitProps) => {
  const layout = useContext(PromptInputContext);
  const isGenerating = status === "submitted" || status === "streaming";

  let icon = <CornerDownLeftIcon className="size-4" />;
  if (status === "submitted") {
    icon = <Spinner />;
  } else if (status === "streaming") {
    icon = <SquareIcon className="size-4" />;
  } else if (status === "error") {
    icon = <XIcon className="size-4" />;
  }

  const button = (
    <Button
      aria-label={isGenerating ? "Stop" : "Submit"}
      className={cn(
        "type-label flex size-8 items-center gap-2 p-0 shadow-none has-[>svg]:p-0",
        className
      )}
      onClick={(event) => {
        if (isGenerating && onStop) {
          event.preventDefault();
          onStop();
          return;
        }
        onClick?.(event);
      }}
      type={isGenerating && onStop ? "button" : "submit"}
      {...props}
    >
      {icon}
    </Button>
  );

  if (!layout?.compact) {
    return button;
  }

  return (
    <span className="size-8 shrink-0">
      <m.span
        className="absolute right-1.5 bottom-1.5 inline-flex"
        layout={layout.animateLayout ? "position" : false}
        transition={{ layout: promptInputLayoutTransition }}
      >
        {button}
      </m.span>
    </span>
  );
};
