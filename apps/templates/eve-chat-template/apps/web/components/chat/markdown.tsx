"use client";

import { cjk } from "@streamdown/cjk";
import { code } from "@streamdown/code";
import { math } from "@streamdown/math";
import { mermaid } from "@streamdown/mermaid";
import { memo, type ComponentProps } from "react";
import { Streamdown } from "streamdown";
import { cn } from "@/lib/utils";

const streamdownPlugins = { cjk, code, math, mermaid };

export const Markdown = memo(function Markdown({
  className,
  ...props
}: ComponentProps<typeof Streamdown>) {
  return (
    <Streamdown
      className={cn(
        "min-w-0 text-[15px] leading-6 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
        className,
      )}
      components={markdownComponents}
      plugins={streamdownPlugins}
      {...props}
    />
  );
});

const text = "text-[15px] leading-6 text-foreground";
const heading = "px-3 font-medium tracking-normal";
const list = "flex flex-col gap-1.5 px-3 pl-8 text-[15px] leading-6 text-foreground";

const markdownComponents: ComponentProps<typeof Streamdown>["components"] = {
  h1: ({ className, ...props }) => (
    <h1 className={cn("mt-7 mb-4 text-xl leading-7", heading, className)} {...props} />
  ),
  h2: ({ className, ...props }) => (
    <h2 className={cn("mt-6 mb-3 text-base leading-6", heading, className)} {...props} />
  ),
  h3: ({ className, ...props }) => (
    <h3 className={cn("mt-5 mb-2 text-sm leading-6", heading, className)} {...props} />
  ),
  h4: ({ className, ...props }) => (
    <h4 className={cn("mt-4 mb-2 text-sm leading-6", heading, className)} {...props} />
  ),
  h5: ({ className, ...props }) => (
    <h5 className={cn("mt-4 mb-2 text-xs leading-5", heading, className)} {...props} />
  ),
  h6: ({ className, ...props }) => (
    <h6
      className={cn("mt-4 mb-2 text-xs leading-5 text-muted-foreground", heading, className)}
      {...props}
    />
  ),
  p: ({ className, ...props }) => <p className={cn("px-3", text, className)} {...props} />,
  ul: ({ className, ...props }) => <ul className={cn("list-disc", list, className)} {...props} />,
  ol: ({ className, ...props }) => (
    <ol className={cn("list-decimal", list, className)} {...props} />
  ),
  li: ({ className, ...props }) => <li className={cn("pl-1", text, className)} {...props} />,
  blockquote: ({ className, ...props }) => (
    <blockquote
      className={cn("mx-3 border-l-2 border-border pl-3", text, "text-muted-foreground", className)}
      {...props}
    />
  ),
  hr: ({ className, ...props }) => (
    <hr className={cn("mx-3 my-4 border-border/70", className)} {...props} />
  ),
  strong: ({ className, ...props }) => (
    <strong className={cn("font-medium text-foreground", className)} {...props} />
  ),
  a: ({ className, ...props }) => (
    <a
      className={cn(
        "font-medium text-foreground underline decoration-border underline-offset-4 transition-colors hover:decoration-foreground",
        className,
      )}
      rel="noreferrer"
      target="_blank"
      {...props}
    />
  ),
  inlineCode: ({ className, ...props }) => (
    <code
      className={cn(
        "rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[0.92em] text-foreground",
        className,
      )}
      {...props}
    />
  ),
};
