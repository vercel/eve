import { describe, expect, it, vi } from "vitest";

describe("text-boundaries", () => {
  it("defers Intl.Segmenter instantiation until a helper is called", async () => {
    vi.resetModules();
    const OriginalSegmenter = Intl.Segmenter;
    let constructed = 0;

    class CountingSegmenter extends OriginalSegmenter {
      constructor(...args: ConstructorParameters<typeof OriginalSegmenter>) {
        super(...args);
        constructed += 1;
      }
    }

    vi.stubGlobal("Intl", { ...Intl, Segmenter: CountingSegmenter });
    try {
      const mod = await import("./text-boundaries.js");
      expect(constructed).toBe(0);

      expect(mod.graphemes("a👨‍👩‍👧‍👦b")).toEqual([
        { end: 1, start: 0, text: "a" },
        { end: 12, start: 1, text: "👨‍👩‍👧‍👦" },
        { end: 13, start: 12, text: "b" },
      ]);
      expect(constructed).toBe(1);

      expect(mod.previousGraphemeBoundary("a👨‍👩‍👧‍👦b", 5)).toBe(1);
      expect(mod.nextGraphemeBoundary("a👨‍👩‍👧‍👦b", 1)).toBe(12);
      expect(mod.graphemeBoundaryAtOrAfter("a👨‍👩‍👧‍👦b", 5)).toBe(12);
      expect(constructed).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
