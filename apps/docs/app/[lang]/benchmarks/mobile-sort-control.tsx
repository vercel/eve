"use client";

import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { useId } from "react";

export type SortDirection = "ascending" | "descending";

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2";

export function MobileSortControl<TKey extends string>({
  options,
  sortKey,
  direction,
  onSelectKey,
  onToggleDirection,
}: {
  options: ReadonlyArray<{ key: TKey; label: string }>;
  sortKey: TKey;
  direction: SortDirection;
  onSelectKey: (key: TKey) => void;
  onToggleDirection: () => void;
}) {
  const selectId = useId();

  return (
    <div className="mb-3 flex items-center justify-between gap-2 text-xs">
      <label className="flex items-center gap-2 text-gray-900" htmlFor={selectId}>
        <span>Sort by</span>
        <select
          className={`h-8 rounded-md border border-gray-300 bg-background-100 px-2 font-medium text-gray-1000 text-xs ${FOCUS_RING}`}
          id={selectId}
          onChange={(event) => onSelectKey(event.target.value as TKey)}
          value={sortKey}
        >
          {options.map((option) => (
            <option key={option.key} value={option.key}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <button
        aria-label={`Sort direction: ${direction}`}
        className={`inline-flex h-8 items-center gap-1 rounded-md border border-gray-300 bg-background-100 px-2.5 font-medium text-gray-1000 text-xs ${FOCUS_RING}`}
        onClick={onToggleDirection}
        type="button"
      >
        {direction === "ascending" ? (
          <>
            <ArrowUpIcon aria-hidden="true" className="size-3" />
            <span>Asc</span>
          </>
        ) : (
          <>
            <ArrowDownIcon aria-hidden="true" className="size-3" />
            <span>Desc</span>
          </>
        )}
      </button>
    </div>
  );
}
