import { describeWorldActorDstBatches } from "#testing/world-actor-dst-suite.js";

describeWorldActorDstBatches({
  batches: [6, 7],
  label: "WorldActor SimulatedWorld DST part 3",
  runThisPart: process.env.DST_SEEDS === undefined,
});
