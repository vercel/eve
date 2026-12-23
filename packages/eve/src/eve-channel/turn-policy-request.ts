import { storedTurnPolicy, type TurnMode, type TurnPolicy } from "#channel/types.js";
export { parseTurnPolicyField } from "#protocol/session-http.js";

export function turnPolicyForRequest(
  mode: TurnMode | undefined,
  channelPolicy: TurnPolicy | undefined,
): TurnPolicy | undefined {
  if (mode !== "steer" || channelPolicy === undefined) return mode;
  return storedTurnPolicy(channelPolicy).turnPolicy === "steer" ? channelPolicy : mode;
}
