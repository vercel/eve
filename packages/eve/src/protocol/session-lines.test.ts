import { expect, it } from "vitest";
import type { SessionEvent } from "#protocol/session-event.js";
import { createEventReader, eventsOfLine, linesOf } from "./session-lines.js";

it("preserves a progress line's prior commit time when reading from a checkpoint", () => {
  const previousCommitAt = "2024-03-04T05:06:07.000Z";
  const reader = createEventReader(previousCommitAt);
  const [progress] = reader.read(
    {
      progress: {
        type: "content.delta",
        data: { partId: "part_0", delta: "hello" },
      },
    },
    42,
  );
  expect(progress?.meta).toMatchObject({
    at: previousCommitAt,
    position: { line: 42, index: 0 },
  });
  const [commit] = reader.read(
    { at: "2024-03-04T05:06:08.000Z", facts: [{ type: "session.started", data: {} }] },
    43,
  );
  expect(commit?.meta.at).toBe("2024-03-04T05:06:08.000Z");
});

const delta = {
  type: "content.delta",
  data: { partId: "part_0", delta: "hello" },
} as unknown as SessionEvent;

it("stamps each progress line with the time it was written", () => {
  const at = "2024-03-04T05:06:09.000Z";
  expect(linesOf([delta], at)).toEqual([{ at, progress: delta }]);
});

it("reads a progress line's own time instead of the previous commit's", () => {
  const modelStartedAt = "2024-03-04T05:06:07.000Z";
  const deltaAt = "2024-03-04T05:06:12.500Z";
  const reader = createEventReader();
  reader.read({ at: modelStartedAt, facts: [{ type: "session.started", data: {} }] }, 0);
  const [stamped] = reader.read({ at: deltaAt, progress: delta }, 1);
  expect(stamped?.meta.at).toBe(deltaAt);
  const [legacy] = reader.read({ progress: delta }, 2);
  expect(legacy?.meta.at).toBe(modelStartedAt);
  expect(eventsOfLine({ at: deltaAt, progress: delta }, 3, modelStartedAt)[0]?.meta.at).toBe(
    deltaAt,
  );
});
