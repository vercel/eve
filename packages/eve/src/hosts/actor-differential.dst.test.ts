import { describe, expect, it } from "vitest";

import { runActorDifferentialSeed } from "#testing/actor-differential-dst-suite.js";

const SEED_COUNT = Number(process.env.DST_SEEDS ?? 12);

describe("FencedActor vs WorldActor differential DST", () => {
  it(`produces identical projected state across ${SEED_COUNT} deterministic seeds`, async () => {
    let nonEmptyTranscripts = 0;
    let nonZeroUsage = 0;
    const seenStatuses = new Set<string>();
    for (let seed = 1; seed <= SEED_COUNT; seed += 1) {
      const { fenced, world } = await runActorDifferentialSeed(seed);
      expect(world, `seed ${seed} diverged`).toEqual(fenced);
      if (fenced.transcript.length > 0) nonEmptyTranscripts += 1;
      if (fenced.usageTotal > 0) nonZeroUsage += 1;
      seenStatuses.add(fenced.status);
    }
    expect(nonEmptyTranscripts).toBeGreaterThan(0);
    expect(nonZeroUsage).toBeGreaterThan(0);
    expect(seenStatuses.size).toBeGreaterThanOrEqual(SEED_COUNT >= 12 ? 2 : 1);
  });
});
