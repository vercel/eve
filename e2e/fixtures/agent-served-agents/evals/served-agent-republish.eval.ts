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
    "A served agent's session keeps working after its snapshot is republished under a new reference, because the agent keeps one stable identity, and a different served agent still cannot reach it.",

  async test(t) {
    skipUnlessDeployed(t);
    const v1 = createClient(t.target, "alpha", "1");
    const v2 = createClient(t.target, "alpha", "2");
    const host = createClient(t.target);

    const started = await v1.sessions.create({ message: "before" });
    await t.require((await started.delivery.result()).reply, equals("served:before"));

    const afterRepublish = await v2.sessions.attach(started.session.id).send("after");
    await t.require((await afterRepublish.result()).reply, equals("served:after"));

    const hostReaches = await rejects(
      async () => await host.sessions.attach(started.session.id).send("intrude"),
    );
    await t.require(hostReaches, equals(true));
  },
});
