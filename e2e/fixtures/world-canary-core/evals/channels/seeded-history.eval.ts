import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";

export default defineEval({
  description: "Custom channel seeds prior history and channel-resolved files before first turn.",
  async test(t) {
    const sessionRef = crypto.randomUUID();
    const createdRes = await t.target.fetch("/seeded", {
      body: JSON.stringify({ mode: "create", sessionRef }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    const created = (await createdRes.json()) as { created: boolean; sessionId: string };
    await t.require(created.created, equals(true));

    await t.target.fetch("/seeded", {
      body: JSON.stringify({ message: "CANARY_SEEDED_RECALL", mode: "send", sessionRef }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    const turn = await t.target.attach(created.sessionId).watch().result();
    turn.expectOk();
    turn.messageIncludes("SEEDED_RECALL:heron");

    const fileRef = crypto.randomUUID();
    const createdFileRes = await t.target.fetch("/seeded", {
      body: JSON.stringify({ mode: "create-with-file", sessionRef: fileRef }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    const createdFile = (await createdFileRes.json()) as { created: boolean; sessionId: string };
    await t.require(createdFile.created, equals(true));
  },
});
