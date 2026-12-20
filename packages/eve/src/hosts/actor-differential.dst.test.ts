import { describe, expect, it } from "vitest";

import { runActorDifferentialSeed } from "#testing/actor-differential-dst-suite.js";

const SEED_COUNT = Number(process.env.DST_SEEDS ?? 12);

describe("FencedActor vs WorldActor differential DST", () => {
  it(`produces identical projected state across ${SEED_COUNT} deterministic seeds`, async () => {
    for (let seed = 1; seed <= SEED_COUNT; seed += 1) {
      const { fenced, world } = await runActorDifferentialSeed(seed);
      expect(world, `seed ${seed} diverged`).toEqual(fenced);
    }
  });
});
