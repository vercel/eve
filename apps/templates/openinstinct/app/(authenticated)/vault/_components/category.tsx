"use client";

import { ArrowLeftIcon, ChevronRightIcon, PlusIcon } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { type ReactNode, useState } from "react";
import {
  parseVaultSetupSearchParams,
  type VaultItem,
  type VaultSetupRequest,
} from "@shared/vault/schema";
import { Button } from "@web/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@web/components/ui/dialog";
import { VaultItemBrowser } from "./items";

export function VaultCategory({
  addDescription = "Sensitive values are encrypted before database storage and are never returned after saving.",
  addTitle,
  initialView,
  items,
  kind,
  renderForm,
  renderImport,
  singular,
  slug,
  title,
}: {
  readonly addDescription?: string;
  readonly addTitle?: (setup: VaultSetupRequest | undefined) => string;
  readonly initialView?: "import";
  readonly items: readonly VaultItem[];
  readonly kind: VaultSetupRequest["kind"];
  readonly renderForm: (options: {
    readonly done: () => void;
    readonly setup: VaultSetupRequest | undefined;
  }) => ReactNode;
  readonly renderImport?: (done: () => void) => ReactNode;
  readonly singular: string;
  readonly slug: string;
  readonly title: string;
}) {
  const searchParams = useSearchParams();
  const requestedSetup = parseVaultSetupSearchParams(
    Object.fromEntries(searchParams.entries())
  );
  const setup =
    requestedSetup.success && requestedSetup.data.kind === kind
      ? requestedSetup.data
      : undefined;
  const startingView = initialView ?? (setup ? "add" : "list");
  const [open, setOpen] = useState(startingView !== "list");
  const [view, setView] = useState<"add" | "import" | "list">(startingView);
  const plural = title.toLocaleLowerCase();
  const showList = () => {
    setView("list");
  };

  return (
    <section aria-label={title}>
      <Dialog
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) showList();
        }}
        open={open}
      >
        <DialogTrigger render={<Button type="button" variant="surface" />}>
          <span className="min-w-0 flex-1">
            <span className="block type-label">{title}</span>
            <span className="block type-supporting-body text-muted-foreground">
              {items.length > 0
                ? `${items.length.toLocaleString()} saved`
                : `No saved ${plural}`}
            </span>
          </span>
          <ChevronRightIcon />
        </DialogTrigger>
        <DialogContent
          animated={false}
          className={
            view === "list"
              ? "grid-rows-[auto_auto_minmax(0,1fr)_auto] overflow-hidden"
              : "no-scrollbar overflow-y-auto"
          }
          variant="responsive"
        >
          {view === "list" ? (
            <>
              <DialogHeader className="pr-10 sm:pr-6">
                <DialogTitle>{title}</DialogTitle>
                <DialogDescription>
                  {items.length > 0
                    ? `Search and manage ${items.length.toLocaleString()} saved ${plural}.`
                    : `Add your first saved ${singular}.`}
                </DialogDescription>
              </DialogHeader>
              <VaultItemBrowser
                items={items}
                searchId={`vault-search-${slug}`}
                title={title}
              />
              <div className="flex justify-end gap-2">
                {renderImport ? (
                  <Button
                    onClick={() => {
                      setView("import");
                    }}
                    type="button"
                    variant="outline"
                  >
                    Bulk import
                  </Button>
                ) : null}
                <Button
                  onClick={() => {
                    setView("add");
                  }}
                  type="button"
                >
                  <PlusIcon />
                  Add {singular}
                </Button>
              </div>
            </>
          ) : (
            <>
              <Button
                onClick={showList}
                size="sm"
                type="button"
                variant="plain"
              >
                <ArrowLeftIcon />
                {title}
              </Button>
              {view === "import" ? (
                renderImport?.(showList)
              ) : (
                <>
                  <DialogHeader className="pr-10 sm:pr-6">
                    <DialogTitle>
                      {addTitle?.(setup) ?? `Add ${singular}`}
                    </DialogTitle>
                    <DialogDescription>{addDescription}</DialogDescription>
                  </DialogHeader>
                  {renderForm({ done: showList, setup })}
                </>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}
