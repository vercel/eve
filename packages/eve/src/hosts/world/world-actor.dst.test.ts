import {
  WORLD_ACTOR_DST_ALL_BATCHES,
  describeWorldActorDstBatches,
  describeWorldActorDstSingleSeed,
} from "#testing/world-actor-dst-suite.js";

describeWorldActorDstSingleSeed();

describeWorldActorDstBatches({
  assertChaosCoverage: true,
  batches: process.env.DST_SEEDS === undefined ? [0, 1, 2] : WORLD_ACTOR_DST_ALL_BATCHES,
  label: "WorldActor SimulatedWorld DST",
});
