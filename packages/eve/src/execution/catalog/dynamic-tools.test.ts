import { describe, expect, it } from "vitest";

import { dynamicToolAnnouncements } from "./dynamic-tools.js";

const KEY = "dynamic-tools";
const hint = (...names: string[]) =>
  `New in your catalog: ${names.join(", ")}. Search an exact name with eve__search for its description and signature.`;

function appended(previous: readonly string[], next: readonly string[]): string | undefined {
  const before = dynamicToolAnnouncements(previous, undefined)[KEY]!.value;
  const after = dynamicToolAnnouncements(next, { [KEY]: before })[KEY];
  return after === undefined || after.value === before ? undefined : after.render(before);
}

describe("dynamicToolAnnouncements", () => {
  it("records the first step as a silent baseline, even with no dynamic entries", () => {
    for (const names of [[], ["a"]] as const) {
      const baseline = dynamicToolAnnouncements(names, undefined)[KEY]!;
      expect(baseline.render(undefined)).toBeUndefined();
    }
    expect(dynamicToolAnnouncements([], undefined)[KEY]!.value).toBe("[]");
    expect(dynamicToolAnnouncements(["a"], undefined)[KEY]!.value).toBe('["a"]');
  });

  it("names newly added deferred entries in sorted order and skips unchanged ones", () => {
    expect(appended([], ["tenant__sync", "export_report"])).toBe(
      hint("export_report", "tenant__sync"),
    );
    expect(appended(["a", "b"], ["a", "b"])).toBeUndefined();
    expect(appended(["a"], ["a", "b"])).toBe(hint("b"));
  });

  it("appends nothing when an entry is removed or returns", () => {
    const recorded = dynamicToolAnnouncements(["a", "b"], undefined)[KEY]!.value;

    expect(appended(["a", "b"], ["a"])).toBeUndefined();
    expect(dynamicToolAnnouncements([], { [KEY]: recorded })).toEqual({});
    expect(dynamicToolAnnouncements(["a"], { [KEY]: recorded })[KEY]!.value).toBe(recorded);
    expect(dynamicToolAnnouncements(["a", "b"], { [KEY]: recorded })[KEY]!.value).toBe(recorded);
  });

  it("caps listed names at 20 with a count and treats the rest as already announced", () => {
    const names = Array.from(
      { length: 25 },
      (_, index) => `tool_${String(index + 1).padStart(2, "0")}`,
    );

    expect(appended([], names)).toBe(hint(...names.slice(0, 20), "and 5 more"));
    expect(appended(names, [...names, "tool_26"])).toBe(hint("tool_26"));
  });

  it("treats an unreadable record as empty and a reordered one as knowing every name", () => {
    const current = dynamicToolAnnouncements(["a"], { [KEY]: "x" })[KEY]!;

    expect(current.value).toBe('["a"]');
    expect(current.render("x")).toBe(hint("a"));
    expect(
      dynamicToolAnnouncements(["a", "b"], { [KEY]: '["b","a"]' })[KEY]!.render('["b","a"]'),
    ).toBeUndefined();
  });
});
