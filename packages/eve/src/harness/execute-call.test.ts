import { describe, expect, it } from "vitest";

import { extractTopLevelStringField } from "#harness/execute-call.js";

describe("extractTopLevelStringField", () => {
  it("extracts a top-level string field from an incomplete JSON prefix", () => {
    expect(
      extractTopLevelStringField('{"name":"notion__search","input":{"query":"he', "name"),
    ).toBe("notion__search");
  });

  it("returns undefined while the string value is still incomplete", () => {
    expect(extractTopLevelStringField('{"name":"notion__sea', "name")).toBeUndefined();
  });

  it("ignores nested fields with the same key inside child objects or arrays", () => {
    expect(
      extractTopLevelStringField(
        '{"input":{"name":"nested_value","items":[{"name":"deep"}]},"name":"linear__list_issues"}',
        "name",
      ),
    ).toBe("linear__list_issues");
    expect(
      extractTopLevelStringField('{"input":{"name":"nested_value"},"other":1', "name"),
    ).toBeUndefined();
  });

  it("decodes JSON escape sequences cleanly", () => {
    expect(extractTopLevelStringField('{"name":"tool_\\u0061\\"b","input":{}}', "name")).toBe(
      'tool_a"b',
    );
  });
});
