import type { RemoteAgentBinding } from "#eve-channel/support.js";
import { parseJsonValue } from "#shared/json.js";

import type { RemoteAgentSession } from "./sessions-over.js";

export function remoteBindingOf(
  address: RemoteAgentSession["address"],
): RemoteAgentBinding & { readonly sessionId: string } {
  const {
    callbackBaseUrl: _baseUrl,
    dynamicBinding,
    kind: _kind,
    nodeId: _nodeId,
    ...binding
  } = address;
  return {
    ...binding,
    ...(dynamicBinding !== undefined && {
      dynamicBinding: parseJsonValue(JSON.parse(JSON.stringify(dynamicBinding))),
    }),
  };
}
