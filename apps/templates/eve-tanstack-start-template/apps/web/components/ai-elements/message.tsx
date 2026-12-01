import { cjk } from "@streamdown/cjk";
import { code } from "@streamdown/code";
import { math } from "@streamdown/math";
import { mermaid } from "@streamdown/mermaid";
import type { UIMessage } from "ai";
import type { ComponentProps, HTMLAttributes } from "react";
import { memo } from "react";
import { Streamdown } from "streamdown";

import { cn } from "@/lib/utils";

/**
 * Props of a message.
 */
export type MessageProps = HTMLAttributes<HTMLDivElement> & {
  from: UIMessage["role"];
};

/**
 * One chat message: the user's on the right, the agent's on the left.
 *
 * @param props - The component props.
 * @returns The message.
 */
export const Message = ({ className, from, ...props }: MessageProps) => (
  <div
    className={cn(
      "group flex w-full max-w-[95%] flex-col gap-2",
      from === "user" ? "is-user ml-auto justify-end" : "is-assistant",
      className
    )}
    {...props}
  />
);

/**
 * Props of a message's content.
 */
export type MessageContentProps = HTMLAttributes<HTMLDivElement>;

/**
 * A message's parts, in the user's bubble or the agent's full-width column.
 *
 * @param props - The component props.
 * @returns The message's parts.
 */
export const MessageContent = ({
  children,
  className,
  ...props
}: MessageContentProps) => (
  <div
    className={cn(
      "is-user:dark flex w-fit max-w-full min-w-0 flex-col gap-2 overflow-hidden text-sm",
      "group-[.is-user]:bg-primary group-[.is-user]:text-primary-foreground group-[.is-user]:ml-auto group-[.is-user]:rounded-2xl group-[.is-user]:px-4 group-[.is-user]:py-2.5",
      // Streamdown links default to text-primary, which matches the user bubble background.
      "group-[.is-user]:[&_[data-streamdown=link]]:text-current",
      "group-[.is-assistant]:text-foreground group-[.is-assistant]:w-full",
      "group-data-[optimistic=true]:opacity-70",
      className
    )}
    {...props}
  >
    {children}
  </div>
);

/**
 * Props of the Markdown response.
 */
export type MessageResponseProps = ComponentProps<typeof Streamdown>;

const streamdownPlugins = { cjk, code, math, mermaid };

/**
 * Agent text, rendered as Markdown while it streams in.
 *
 * @param props - The component props.
 * @returns The rendered Markdown.
 */
export const MessageResponse = memo(
  ({ className, ...props }: MessageResponseProps) => (
    <Streamdown
      className={cn(
        "size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
        className
      )}
      plugins={streamdownPlugins}
      {...props}
    />
  ),
  (prevProps, nextProps) =>
    prevProps.children === nextProps.children &&
    nextProps.isAnimating === prevProps.isAnimating
);

MessageResponse.displayName = "MessageResponse";
