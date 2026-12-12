import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";

import { createClient, skipUnlessDeployed } from "./served-client.js";

export default defineEval({
  description:
    "A request that selects a served agent runs that agent's compiled bundle, restored on an instance that never had it, across several turns, while the deployment's own agent keeps answering.",

  async test(t) {
    skipUnlessDeployed(t);
    const served = createClient(t.target, "alpha");
    const host = createClient(t.target);

    const first = await served.sessions.create({ message: "one" });
    await t.require((await first.delivery.result()).reply, equals("served:one"));

    for (const turn of ["two", "three", "four"]) {
      const delivery = await first.session.send(turn);
      await t.require((await delivery.result()).reply, equals(`served:${turn}`));
    }

    const own = await host.sessions.create({ message: "one" });
    await t.require((await own.delivery.result()).reply, equals("host:one"));
  },
});
