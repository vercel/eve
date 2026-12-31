import { describe, expect, it } from "vitest";

import { ViewportScroll } from "./viewport.js";

describe("ViewportScroll", () => {
  const lines = Array.from({ length: 10 }, (_, index) => `row-${index}`);

  it("stays pinned to the bottom by default and tracks new content", () => {
    const viewport = new ViewportScroll();
    expect(viewport.anchorTop).toBeUndefined();
    expect(viewport.slice(lines, 4)).toEqual({
      rows: ["row-6", "row-7", "row-8", "row-9"],
      startLine: 6,
      hiddenBelow: 0,
    });
  });

  it("holds the reading position steady while new lines stream in", () => {
    const viewport = new ViewportScroll();
    viewport.slice(lines, 4);
    expect(viewport.scrollUp(3)).toBe(true);
    expect(viewport.slice(lines, 4)).toEqual({
      rows: ["row-3", "row-4", "row-5", "row-6"],
      startLine: 3,
      hiddenBelow: 3,
    });

    const grown = [...lines, "row-10", "row-11"];
    expect(viewport.slice(grown, 4)).toEqual({
      rows: ["row-3", "row-4", "row-5", "row-6"],
      startLine: 3,
      hiddenBelow: 5,
    });
  });

  it("scrolls back down and re-pins at the bottom", () => {
    const viewport = new ViewportScroll();
    viewport.slice(lines, 4);
    viewport.scrollUp(4);
    expect(viewport.scrollDown(2)).toBe(true);
    expect(viewport.anchorTop).toBe(4);
    expect(viewport.scrollDown(10)).toBe(true);
    expect(viewport.anchorTop).toBeUndefined();
  });
});
