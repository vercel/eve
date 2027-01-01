import {
  refreshChannelStatus,
  type RefreshChannelStatusInput,
  type RefreshChannelStatusResult,
} from "#execution/session/status-keepalive-step.js";
import type { WithSessionStateDelta } from "#execution/session/state-delta.js";

export async function refreshChannelStatusStep(
  input: RefreshChannelStatusInput,
): Promise<WithSessionStateDelta<RefreshChannelStatusResult>> {
  "use step";
  return await refreshChannelStatus(input);
}
refreshChannelStatusStep.maxRetries = 0;
