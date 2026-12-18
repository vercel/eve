import type { SessionEventMeta } from "eve/client";
import { defineEval } from "eve/evals";
import { equals, satisfies } from "eve/evals/expect";

function ascending(positions: readonly SessionEventMeta["position"][]): boolean {
  return positions.every((position, index) => {
    const previous = positions[index - 1];
    if (previous === undefined) return true;
    return (
      position.line > previous.line ||
      (position.line === previous.line && position.index > previous.index)
    );
  });
}

export default defineEval({
  description: "Durable stream positions are strictly ascending and stable across cursor rewind.",
  async test(t) {
    const turn = await t.send("CANARY_STREAM_IDS");
    turn.expectOk();
    const positions = turn.events.map((event) => event.meta.position);
    await t.require(
      positions,
      satisfies<readonly SessionEventMeta["position"][]>(
        (value) => value.length > 0 && ascending(value),
        "positions ascend",
      ),
    );
    const replay = await t.target.attach(turn.sessionId, { startIndex: 0 }).watch().result();
    await t.require(
      replay.events.map((event) => event.meta.position),
      equals(positions),
    );
  },
});
