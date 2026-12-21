import { authoringEventTypes } from "#protocol/session-events/authoring.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { assertHookForm, type StreamEventHook } from "#definitions/authoring/hook.js";
import { assertKnownEventKey } from "#definitions/authoring/removed-event-keys.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import { expectFunction, expectObjectRecord } from "#internal/authored-module.js";

const HOOK_EVENT_KEYS: ReadonlySet<string> = new Set([...authoringEventTypes, "*"]);

export function normalizeHookHandlers(
  value: unknown,
  source: Pick<ModuleSourceRef, "exportName" | "logicalPath">,
): Readonly<Record<string, StreamEventHook<SessionEvent>>> {
  const subject = `the hook export "${source.exportName ?? "default"}" from "${source.logicalPath}"`;
  const record = expectObjectRecord(value, `Expected ${subject} to return an object.`);
  assertHookForm(
    record,
    `The hook export "${source.exportName ?? "default"}" from "${source.logicalPath}"`,
  );
  const events =
    record.events === undefined
      ? {}
      : expectObjectRecord(record.events, `Expected ${subject} to expose \`events\` as an object.`);
  const handlers: Record<string, StreamEventHook<SessionEvent>> = {};
  for (const [key, handler] of Object.entries(events)) {
    assertKnownEventKey(key, HOOK_EVENT_KEYS, `Hook "${source.logicalPath}"`);
    if (handler === undefined) continue;
    handlers[key] = expectFunction(
      handler,
      `Expected ${subject} to provide a function for "events.${key}".`,
    ) as StreamEventHook<SessionEvent>;
  }
  return handlers;
}
