"use client";

import { Globe2Icon, SearchIcon, Trash2Icon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@web/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@web/components/ui/input-group";
import { Label } from "@web/components/ui/label";
import type { VaultItem } from "@shared/vault/schema";
import { api } from "@web/trpc/client";

const VAULT_DIALOG_PAGE_SIZE = 50;

export function VaultItemBrowser({
  items,
  searchId,
  title,
}: {
  readonly items: readonly VaultItem[];
  readonly searchId: string;
  readonly title: string;
}) {
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(VAULT_DIALOG_PAGE_SIZE);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filteredItems = normalizedQuery
    ? items.filter((item) =>
        `${item.label}\n${item.account}`
          .toLocaleLowerCase()
          .includes(normalizedQuery)
      )
    : items;
  const visibleItems = filteredItems.slice(0, visibleCount);

  return (
    <>
      {items.length > 0 ? (
        <div>
          <Label className="sr-only" htmlFor={searchId}>
            Search {title.toLocaleLowerCase()}
          </Label>
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon />
            </InputGroupAddon>
            <InputGroupInput
              id={searchId}
              onChange={(event) => {
                setQuery(event.target.value);
                setVisibleCount(VAULT_DIALOG_PAGE_SIZE);
              }}
              placeholder="Search by name or account"
              type="search"
              value={query}
            />
          </InputGroup>
        </div>
      ) : (
        <div />
      )}

      <section
        aria-label={`${title} list`}
        className="-mx-4 no-scrollbar min-h-0 overflow-y-auto px-4"
        onScroll={(event) => {
          const list = event.currentTarget;
          const nearEnd =
            list.scrollHeight - list.scrollTop - list.clientHeight < 96;
          if (nearEnd && visibleCount < filteredItems.length) {
            setVisibleCount((count) =>
              Math.min(count + VAULT_DIALOG_PAGE_SIZE, filteredItems.length)
            );
          }
        }}
      >
        {visibleItems.length > 0 ? (
          <VaultItemList items={visibleItems} />
        ) : query.trim() ? (
          <p className="py-10 text-center type-supporting-body text-muted-foreground">
            No matches for “{query.trim()}”
          </p>
        ) : (
          <p className="py-10 text-center type-supporting-body text-muted-foreground">
            No saved {title.toLocaleLowerCase()} yet.
          </p>
        )}
      </section>
    </>
  );
}

export function VaultItemList({
  items,
}: {
  readonly items: readonly VaultItem[];
}) {
  return (
    <div className="divide-y divide-border/50">
      {items.map((item) => (
        <VaultItemRow item={item} key={item.id} />
      ))}
    </div>
  );
}

function VaultItemRow({ item }: { readonly item: VaultItem }) {
  const router = useRouter();
  const remove = api.vault.remove.useMutation({
    onSuccess: () => {
      router.refresh();
    },
  });

  return (
    <div className="flex min-w-0 items-center gap-3 py-3">
      <VaultItemIcon item={item} />
      <div className="min-w-0 flex-1">
        <p className="truncate type-label">{item.label}</p>
        {item.account ? (
          <p className="truncate type-supporting-body text-muted-foreground">
            {item.account}
          </p>
        ) : null}
      </div>
      <Button
        aria-label={`Remove ${item.label}`}
        disabled={remove.isPending}
        onClick={() => {
          remove.mutate({ id: item.id });
        }}
        size="icon-sm"
        type="button"
        variant="quiet"
      >
        <Trash2Icon />
      </Button>
    </div>
  );
}

function VaultItemIcon({ item }: { readonly item: VaultItem }) {
  const faviconUrl = loginFaviconUrl(item);
  return (
    <span className="relative flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted text-muted-foreground">
      <Globe2Icon className="size-4" />
      {faviconUrl ? (
        // Imported domains cannot be declared in Next Image configuration.
        // oxlint-disable-next-line nextjs/no-img-element -- user-imported favicon URL
        <img
          alt=""
          className="absolute inset-0 size-full bg-background object-contain p-1"
          onError={(event) => {
            event.currentTarget.remove();
          }}
          referrerPolicy="no-referrer"
          src={faviconUrl}
        />
      ) : null}
    </span>
  );
}

function loginFaviconUrl(item: VaultItem): string | undefined {
  if (item.kind !== "login") return undefined;
  const hostname = item.account.split(" · ", 1)[0]?.trim();
  if (!hostname || !hostname.includes(".") || hostname.includes(" ")) {
    return undefined;
  }
  try {
    return new URL("/favicon.ico", `https://${hostname}`).toString();
  } catch {
    return undefined;
  }
}
