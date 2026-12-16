import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import { eveBenchmark, orderedModels } from "./eve-results";
import { createBenchmarksOgImage, createEvalsOgImage } from "./og-image";

function countWhitePixelsInRegion(
  buffer: Buffer,
  region: { xMin: number; xMax: number; yMin: number; yMax: number },
): number {
  const image = PNG.sync.read(buffer);
  let whitePixels = 0;
  for (let y = region.yMin; y < region.yMax; y += 1) {
    for (let x = region.xMin; x < region.xMax; x += 1) {
      const offset = (y * image.width + x) * 4;
      if (
        image.data[offset]! > 200 &&
        image.data[offset + 1]! > 200 &&
        image.data[offset + 2]! > 200
      ) {
        whitePixels += 1;
      }
    }
  }
  return whitePixels;
}

describe("benchmark OG images", () => {
  it("draws the eve wordmark in the authoring OG image", async () => {
    const response = await createEvalsOgImage([]);
    expect(
      countWhitePixelsInRegion(Buffer.from(await response.arrayBuffer()), {
        xMin: 60,
        xMax: 160,
        yMin: 60,
        yMax: 90,
      }),
    ).toBeGreaterThan(300);
  });

  it("renders the harness OG image with the eve wordmark at 2x resolution", async () => {
    const dataset = eveBenchmark.datasets["deepswe-lean"];
    const response = await createBenchmarksOgImage(dataset ? orderedModels(dataset) : []);
    expect(
      countWhitePixelsInRegion(Buffer.from(await response.arrayBuffer()), {
        xMin: 2020,
        xMax: 2280,
        yMin: 120,
        yMax: 240,
      }),
    ).toBeGreaterThan(1500);
  });
});
