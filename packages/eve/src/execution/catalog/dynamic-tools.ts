import type { Announcement } from "#harness/announcements.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";

import { compareCodeUnits } from "./rank.js";

const ANNOUNCEMENT_KEY = "dynamic-tools";
const MAX_LISTED_NAMES = 20;

export function dynamicToolAnnouncements(
  dynamicDeferred: readonly string[],
  announced: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, Announcement>> {
  const recorded = announced?.[ANNOUNCEMENT_KEY];
  const present = [...new Set(dynamicDeferred)].sort(compareCodeUnits);
  if (present.length === 0 && recorded !== undefined) return {};
  const names = new Set([...recordedNames(recorded), ...present]);
  return {
    [ANNOUNCEMENT_KEY]: {
      value: JSON.stringify([...names].sort(compareCodeUnits)),
      render: (previous) => {
        if (previous === undefined) return undefined;
        const known = new Set(recordedNames(previous));
        const added = present.filter((name) => !known.has(name));
        return added.length === 0 ? undefined : renderAdded(added);
      },
    },
  };
}

function renderAdded(added: readonly string[]): string {
  const listed = added.slice(0, MAX_LISTED_NAMES);
  const more = added.length - listed.length;
  const names = more > 0 ? [...listed, `and ${more} more`] : listed;
  return `New in your catalog: ${names.join(", ")}. Search an exact name with ${SEARCH_TOOL_NAME} for its description and signature.`;
}

function recordedNames(value: string | undefined): readonly string[] {
  if (value === undefined) return [];
  try {
    const names: unknown = JSON.parse(value);
    return Array.isArray(names)
      ? names.filter((name): name is string => typeof name === "string")
      : [];
  } catch {
    return [];
  }
}
