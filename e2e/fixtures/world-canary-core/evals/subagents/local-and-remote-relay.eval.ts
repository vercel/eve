import { defineEval } from "eve/evals";

import { USER_HEADER } from "../../agent/constants.js";

export default defineEval({
  description: "Local subagent HITL approval relay and remote loopback principal forwarding.",
  timeoutMs: 180_000,
  async test(t) {
    const session = await t.session();
    const parked = await session.send("CANARY_WORKER_RELAY");
    const req = parked.session.requireInteraction({ toolName: "ship_release" });
    const resumed = await session.respond([
      { interactionId: req.interactionId, optionId: "approve" },
    ]);
    resumed.expectOk();
    let reply = resumed.reply;
    let cur = resumed.session;
    for (let attempt = 0; attempt < 6 && !reply?.includes("WORKER_SHIPPED"); attempt += 1) {
      const live = t.target.attach(cur.id!, { startIndex: cur.state!.streamIndex }).watch();
      const next = (await live.result()).expectOk();
      reply = next.reply;
      cur = next.session;
    }
    if (!reply?.includes("WORKER_SHIPPED")) {
      throw new Error(`Expected WORKER_SHIPPED reply, got: ${reply}`);
    }

    const remote = await t.send("CANARY_REMOTE_WHOAMI", {
      headers: { [USER_HEADER]: "alice-canary" },
    });
    remote.expectOk();
    remote.messageIncludes("alice-canary");
    remote.messageIncludes("canary-router");
  },
});
