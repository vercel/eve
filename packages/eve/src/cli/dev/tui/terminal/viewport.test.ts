import { describe, expect, it } from "vitest";

import { ViewportScroll } from "./viewport.js";

describe("ViewportScroll", () => {
  const lines = Array.from({ length: 10 }, (_, index) => `row-${index}`);

  it("stays pinned to the bottom by default and tracks new content", () => {
    const viewport = new ViewportScroll();
    expect(viewport.isPinned).toBe(true);
    expect(viewport.slice(lines, 4)).toEqual({
      rows: ["row-6", "row-7", "row-8", "row-9"],
      hiddenBelow: 0,
      maxScroll: 6,
    });
  });

  it("freezes the reading position when scrolled up and clamps to maxScroll", () => {
    const viewport = new ViewportScroll();
    expect(viewport.scrollUp(3, 6)).toBe(true);
    expect(viewport.isPinned).toBe(false);
    expect(viewport.slice(lines, 4)).toEqual({
      rows: ["row-3", "row-4", "row-5", "row-6"],
      hiddenBelow: 3,
      maxScroll: 6,
    });

    expect(viewport.scrollUp(100, 6)).toBe(true);
    expect(viewport.slice(lines, 4)).toEqual({
      rows: ["row-0", "row-1", "row-2", "row-3"],
      hiddenBelow: 6,
      maxScroll: 6,
    });
  });

  it("scrolls back down and re-pins at the bottom", () => {
    const viewport = new ViewportScroll();
    viewport.scrollUp(4, 6);
    expect(viewport.scrollDown(2)).toBe(true);
    expect(viewport.offsetFromBottom).toBe(2);
    expect(viewport.scrollToBottom()).toBe(true);
    expect(viewport.isPinned).toBe(true);
    expect(viewport.scrollToBottom()).toBe(false);
  });
});
