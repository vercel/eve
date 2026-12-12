import { defineEval, type EveEvalTargetHandle } from "eve/evals";
import { satisfies } from "eve/evals/expect";

import { createClient, median, skipUnlessDeployed } from "./served-client.js";

const WARM_REQUESTS = 15;
const ALLOWED_EXTRA_MS = 250;

async function timedInfo(target: EveEvalTargetHandle, servedAgent?: string): Promise<number> {
  const client = createClient(target, servedAgent);
  const start = performance.now();
  await client.info();
  return performance.now() - start;
}

export default defineEval({
  description:
    "Serving a second agent from a restored bundle adds no meaningful latency once warm: the median of repeated /eve/v1/info reads for the served agent stays within a fixed margin of the deployment's own agent.",

  async test(t) {
    skipUnlessDeployed(t);
    const cold = await timedInfo(t.target, "alpha");
    const hostTimes: number[] = [];
    const servedTimes: number[] = [];
    for (let i = 0; i < WARM_REQUESTS; i += 1) {
      hostTimes.push(await timedInfo(t.target));
      servedTimes.push(await timedInfo(t.target, "alpha"));
    }
    const hostMedian = median(hostTimes);
    const servedMedian = median(servedTimes);
    console.log(
      `served-agent latency: first served read ${cold.toFixed(0)} ms, warm median own ${hostMedian.toFixed(0)} ms, served ${servedMedian.toFixed(0)} ms`,
    );

    await t.require(
      servedMedian - hostMedian,
      satisfies(
        (extra: number) => extra <= ALLOWED_EXTRA_MS,
        `the served agent's warm median is within ${ALLOWED_EXTRA_MS} ms of the deployment's own`,
      ),
    );
  },
});
