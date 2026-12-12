import { describeWorldActorDstBatches } from "#testing/world-actor-dst-suite.js";

describeWorldActorDstBatches({
  batches: [3, 4, 5],
  label: "WorldActor SimulatedWorld DST part 2",
  runThisPart: process.env.DST_SEEDS === undefined,
});
