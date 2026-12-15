import { expect, it } from "vitest";

import { readTurnState, writeTurnState } from "#harness/session-machine/state.js";

it("refuses a turn state that a pre-v20 checkpoint left unmigrated", () => {
  expect(() =>
    readTurnState({ "eve.harness.turnState": { remembered: {}, suspended: [] } }),
  ).toThrow(/pre-v20 turn shape/);
  expect(() => readTurnState({ "eve.harness.turnState": { remembered: {} } })).toThrow(
    /pre-v20 turn shape/,
  );
});

it("drops the turn state key once nothing is left in it", () => {
  const written = writeTurnState({ state: { other: 1 } }, { batches: [], remembered: {} });
  expect(written.state).toEqual({ other: 1 });
  expect(readTurnState(written.state)).toEqual({ batches: [], remembered: {} });
});
