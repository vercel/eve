import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";

import { createClient, skipUnlessDeployed } from "./served-client.js";

async function rejects(attempt: () => Promise<unknown>): Promise<boolean> {
  return await attempt().then(
    () => false,
    () => true,
  );
}

export default defineEval({
  description:
    "A session belongs to the agent that started it: the deployment's own agent cannot message a served agent's session, and a served agent cannot message the deployment's own.",

  async test(t) {
    skipUnlessDeployed(t);
    const served = createClient(t.target, "alpha");
    const host = createClient(t.target);

    const servedSession = await served.sessions.create({ message: "mine" });
    await servedSession.delivery.result();
    const hostSession = await host.sessions.create({ message: "mine" });
    await hostSession.delivery.result();

    const hostReachesServed = await rejects(
      async () => await host.sessions.attach(servedSession.session.id).send("intrude"),
    );
    const servedReachesHost = await rejects(
      async () => await served.sessions.attach(hostSession.session.id).send("intrude"),
    );

    await t.require(hostReachesServed, equals(true));
    await t.require(servedReachesHost, equals(true));

    const stillServed = await servedSession.session.send("again");
    await t.require((await stillServed.result()).reply, equals("served:again"));
  },
});
