import { describe, expect, it } from "vitest";

import { extractSelectedText, highlightViewportRow, ViewportScroll } from "./viewport.js";

describe("ViewportScroll", () => {
  const lines = Array.from({ length: 10 }, (_, index) => `row-${index}`);

  it("stays pinned to the bottom by default and tracks new content", () => {
    const viewport = new ViewportScroll();
    expect(viewport.isPinned).toBe(true);
    expect(viewport.slice(lines, 4)).toEqual({
      rows: ["row-6", "row-7", "row-8", "row-9"],
      startLine: 6,
      hiddenBelow: 0,
      maxScroll: 6,
    });
  });

  it("holds the reading position steady while new lines stream in", () => {
    const viewport = new ViewportScroll();
    viewport.slice(lines, 4);
    expect(viewport.scrollUp(3)).toBe(true);
    expect(viewport.isPinned).toBe(false);
    expect(viewport.slice(lines, 4)).toEqual({
      rows: ["row-3", "row-4", "row-5", "row-6"],
      startLine: 3,
      hiddenBelow: 3,
      maxScroll: 6,
    });

    const grown = [...lines, "row-10", "row-11"];
    expect(viewport.slice(grown, 4)).toEqual({
      rows: ["row-3", "row-4", "row-5", "row-6"],
      startLine: 3,
      hiddenBelow: 5,
      maxScroll: 8,
    });
  });

  it("scrolls back down and re-pins at the bottom", () => {
    const viewport = new ViewportScroll();
    viewport.slice(lines, 4);
    viewport.scrollUp(4);
    expect(viewport.scrollDown(2)).toBe(true);
    expect(viewport.anchorTop).toBe(4);
    expect(viewport.scrollDown(10)).toBe(true);
    expect(viewport.isPinned).toBe(true);
    expect(viewport.scrollToBottom()).toBe(false);
  });

  it("highlights and extracts dragged text selections", () => {
    const selection = {
      anchor: { line: 0, column: 2 },
      head: { line: 1, column: 4 },
      dragging: true,
    };
    const highlighted = highlightViewportRow("hello world", 0, selection, 11);
    expect(highlighted).toBe("he\x1b[7mllo world\x1b[27m");
    expect(extractSelectedText(["\x1b[1mhello world\x1b[22m", "second line"], selection)).toBe(
      "llo world\nsecon",
    );
  });
});
