import { describeWorldActorDstBatches } from "#testing/world-actor-dst-suite.js";

describeWorldActorDstBatches({
  batches: [8, 9],
  label: "WorldActor SimulatedWorld DST part 4",
  runThisPart: process.env.DST_SEEDS === undefined,
});
