"use client";

import type { ComponentProps, ReactNode } from "react";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@web/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@web/components/ui/dialog";
import { cn } from "@web/components/class-names";

export const ModelSelector = Dialog;
export const ModelSelectorTrigger = DialogTrigger;
export const ModelSelectorList = CommandList;
export const ModelSelectorEmpty = CommandEmpty;
export const ModelSelectorGroup = CommandGroup;
export const ModelSelectorItem = CommandItem;
export const ModelSelectorShortcut = CommandShortcut;

export function ModelSelectorContent({
  children,
  className,
  title = "Choose a model",
  ...props
}: ComponentProps<typeof DialogContent> & { readonly title?: ReactNode }) {
  return (
    <DialogContent
      aria-describedby={undefined}
      className={cn("border-none p-0 outline outline-border", className)}
      {...props}
    >
      <DialogTitle className="sr-only">{title}</DialogTitle>
      <Command className="**:data-[slot=command-input-wrapper]:h-auto">
        {children}
      </Command>
    </DialogContent>
  );
}

export function ModelSelectorInput({
  className,
  ...props
}: ComponentProps<typeof CommandInput>) {
  return <CommandInput className={cn("h-auto py-3.5", className)} {...props} />;
}

export function ModelSelectorLogo({
  className,
  provider,
  ...props
}: Omit<ComponentProps<"img">, "alt" | "src"> & {
  readonly provider: string;
}) {
  return (
    // The official AI Elements selector uses the models.dev provider artwork.
    // oxlint-disable-next-line nextjs/no-img-element -- external provider artwork
    <img
      {...props}
      alt=""
      className={cn("size-4 shrink-0 dark:invert", className)}
      height={16}
      src={`https://models.dev/logos/${provider}.svg`}
      width={16}
    />
  );
}
