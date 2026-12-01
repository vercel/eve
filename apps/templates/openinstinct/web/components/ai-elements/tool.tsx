"use client";

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@web/components/ui/collapsible";
import { cn } from "@web/components/class-names";
import type { DynamicToolUIPart } from "ai";
import {
  CheckCircleIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleIcon,
  ClockIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

type ToolStatus = DynamicToolUIPart["state"];

const statusPresentation = {
  "approval-requested": {
    icon: <ClockIcon className="size-4" />,
    label: "Awaiting approval",
  },
  "approval-responded": {
    icon: <CheckCircleIcon className="size-4" />,
    label: "Responded",
  },
  "input-available": {
    icon: <CircleIcon className="size-4 animate-pulse" />,
    label: "Running",
  },
  "input-streaming": {
    icon: <CircleIcon className="size-4" />,
    label: "Pending",
  },
  "output-available": {
    icon: <CheckCircleIcon className="size-4" />,
    label: "Completed",
  },
  "output-denied": {
    icon: <XIcon className="size-4" />,
    label: "Denied",
  },
  "output-error": {
    icon: <CircleAlertIcon className="size-4" />,
    label: "Error",
  },
} satisfies Record<ToolStatus, { icon: ReactNode; label: string }>;

function Tool({ className, ...props }: ComponentProps<typeof Collapsible>) {
  return (
    <Collapsible
      className={cn("group not-prose w-full", className)}
      data-slot="chat-tool"
      {...props}
    />
  );
}

function ToolHeader({
  className,
  status,
  statusLabel,
  title,
  ...props
}: Omit<ComponentProps<typeof CollapsibleTrigger>, "children" | "title"> & {
  status: ToolStatus;
  statusLabel?: string;
  title: ReactNode;
}) {
  const presentation = statusPresentation[status];

  return (
    <CollapsibleTrigger
      className={cn(
        "flex w-full items-center gap-2 py-0.5 text-left text-muted-foreground transition-colors hover:text-foreground",
        className
      )}
      data-slot="chat-tool-trigger"
      {...props}
    >
      <WrenchIcon className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate type-label">{title}</span>
      <span
        className={cn(
          "flex shrink-0 items-center gap-1 type-caption",
          status === "output-error" && "text-destructive"
        )}
        data-status={status}
      >
        {presentation.icon}
        {statusLabel ?? presentation.label}
      </span>
      <ChevronRightIcon className="size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-90" />
    </CollapsibleTrigger>
  );
}

function ToolContent({
  className,
  ...props
}: ComponentProps<typeof CollapsibleContent>) {
  return (
    <CollapsibleContent
      className={cn(
        "space-y-4 py-2 text-popover-foreground outline-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-top-2 data-[state=open]:animate-in data-[state=open]:slide-in-from-top-2",
        className
      )}
      data-slot="chat-tool-content"
      {...props}
    />
  );
}

function ToolInput({
  className,
  input,
  ...props
}: ComponentProps<"div"> & { input: unknown }) {
  return (
    <div className={cn("space-y-2 overflow-hidden", className)} {...props}>
      <p className="type-label text-muted-foreground">Parameters</p>
      <pre className="overflow-x-auto rounded-md bg-muted/50 p-3 type-code">
        <code>{JSON.stringify(input, null, 2)}</code>
      </pre>
    </div>
  );
}

function ToolOutput({
  className,
  errorText,
  output,
  ...props
}: ComponentProps<"div"> & { errorText?: string; output?: unknown }) {
  if (output === undefined && !errorText) return null;

  const content =
    typeof output === "string" ? output : JSON.stringify(output, null, 2);

  return (
    <div className={cn("space-y-2", className)} {...props}>
      <p className="type-label text-muted-foreground">
        {errorText ? "Error" : "Result"}
      </p>
      <div
        className={cn(
          "overflow-x-auto rounded-md bg-muted/50 p-3 type-supporting-body whitespace-pre-wrap",
          errorText && "bg-destructive/10 text-destructive"
        )}
      >
        {errorText ?? content}
      </div>
    </div>
  );
}

export { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput };
