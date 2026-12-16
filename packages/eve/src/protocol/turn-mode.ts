/** Whether a message joins a running turn (`"steer"`) or waits for it to end (`"queue"`). */
export type TurnMode = "steer" | "queue";

/**
 * What a steering message does when the running turn runs as another principal.
 * - `"match"` (the default): it joins only a turn whose caller is its sender.
 * - `"retain"`: it also joins another principal's turn as input, and the turn retains its caller.
 */
export type PrincipalPolicy = "match" | "retain";

/**
 * Controls how a channel message interacts with an active turn: `"steer"` joins it, and
 * `"queue"` waits for it to end. `"steer"` is `{ mode: "steer" }`, and `"queue"` is
 * `{ mode: "queue" }`.
 *
 * A steering policy's `principal` decides what the message does when the turn runs as someone
 * else:
 * - `"match"` (the default): the message waits for the turn to end, then starts a turn as its sender.
 * - `"retain"`: the message joins as input, and the turn retains its caller.
 */
export type TurnPolicy =
  | TurnMode
  | { readonly mode: "queue" }
  | { readonly mode: "steer"; readonly principal?: PrincipalPolicy };
