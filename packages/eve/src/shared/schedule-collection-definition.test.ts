import { describe, expect, it } from "vitest";

import {
  readScheduleCollectionSource,
  stampScheduleCollectionSource,
} from "#shared/schedule-collection-definition.js";

const identity = (application: string, logicalPath = "schedules/wake.ts") => ({
  application,
  collection: "wake",
  logicalPath,
  sourceId: logicalPath,
});

describe("schedule collection source identity", () => {
  it("keeps one identity per application on a definition shared by several applications", () => {
    const definition = {};
    stampScheduleCollectionSource(definition, identity("bot-a"));
    stampScheduleCollectionSource(definition, identity("bot-b"));

    expect(readScheduleCollectionSource(definition, "bot-a")?.application).toBe("bot-a");
    expect(readScheduleCollectionSource(definition, "bot-b")?.application).toBe("bot-b");
    expect(readScheduleCollectionSource(definition)).toBeUndefined();
    expect(readScheduleCollectionSource(definition, "bot-c")).toBeUndefined();
  });

  it("returns the sole identity when the reader names no stamping application", () => {
    const definition = {};
    stampScheduleCollectionSource(definition, identity("shared-service"));

    expect(readScheduleCollectionSource(definition)?.application).toBe("shared-service");
    expect(readScheduleCollectionSource(definition, "builder")?.application).toBe("shared-service");
  });

  it("accepts the same identity twice and rejects another for the same application", () => {
    const definition = {};
    stampScheduleCollectionSource(definition, identity("bot-a"));
    stampScheduleCollectionSource(definition, identity("bot-a"));

    expect(() =>
      stampScheduleCollectionSource(definition, identity("bot-a", "schedules/other.ts")),
    ).toThrow("Schedule collection source identity does not match its compiled module.");
  });

  it("reads nothing from an unstamped definition", () => {
    expect(readScheduleCollectionSource({}, "bot-a")).toBeUndefined();
  });
});
