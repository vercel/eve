import { activeAlsContext } from "#context/container.js";
import { isInReadOnlyState } from "#context/read-only-state.js";
import { isInWorkflowStep } from "#context/workflow-step.js";
import { defineState, type StateHandle } from "#definitions/authoring/state.js";
import type { Announcement } from "#harness/announcements.js";
import type {
  HarnessAnnouncement,
  HarnessCallContext,
  HarnessCallOverrides,
} from "#shared/harness-definition.js";
import type { JsonValue } from "#shared/json.js";

export interface StickyState<T> {
  read(): T;
  update(updater: (current: T) => T): void;
}

const handles = new Map<string, StateHandle<unknown>>();

export function createStickyState<T>(key: string, initial: () => T): StickyState<T> {
  const handle =
    (handles.get(key) as StateHandle<T> | undefined) ??
    (() => {
      const created = defineState<T>(key, initial);
      handles.set(key, created as StateHandle<unknown>);
      return created;
    })();
  const fallback = initial();
  return {
    read: () => {
      if (activeAlsContext() === undefined || isInWorkflowStep()) return fallback;
      return handle.get();
    },
    update: (updater) => {
      if (activeAlsContext() === undefined || isInWorkflowStep() || isInReadOnlyState()) return;
      handle.update(updater);
    },
  };
}

export async function commitAfterTurnCall<T>(
  ctx: HarnessCallContext,
  below: (overrides?: HarnessCallOverrides) => Promise<T>,
  commit: () => void | Promise<void>,
): Promise<T> {
  if (ctx.purpose !== "turn") return await below();
  let ok = false;
  try {
    const result = await below();
    ok = true;
    return result;
  } finally {
    if (ok || ctx.hasEmittedOutput) await commit();
  }
}

export const toHarnessAnnouncement = (
  key: string,
  { metadata, ...rest }: Announcement,
): HarnessAnnouncement => ({
  ...rest,
  key,
  ...(metadata !== undefined && { metadata: metadata as Readonly<Record<string, JsonValue>> }),
});
