import type { RelayRoute } from "#shared/session-types.js";
import type { RemoteAgentBinding } from "#shared/session-types.js";
import { isNonEmptyString, isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";
import { isSessionInboxAddress } from "#shared/session-inbox-address.js";

export interface WorkflowAskRoute {
  readonly control: string;
}

export interface Relay extends RelayRoute {
  readonly workflowAsk?: WorkflowAskRoute;
  readonly runId?: string;
  readonly receipts?: Readonly<Record<string, string>>;
}

export function parseRelay(value: unknown): Relay | undefined {
  if (!isObject(value) || typeof value.childContinuationToken !== "string") return undefined;
  const {
    childContinuationToken,
    inputSource,
    childSessionInbox,
    remote,
    workflowAsk,
    runId,
    receipts,
  } = value;
  if (inputSource !== undefined && !isNonEmptyString(inputSource)) return undefined;
  if (childSessionInbox !== undefined && !isSessionInboxAddress(childSessionInbox))
    return undefined;
  const parsedRemote = remote === undefined ? undefined : parseRemoteAgentBinding(remote);
  if (remote !== undefined && parsedRemote === undefined) return undefined;
  const control =
    isObject(workflowAsk) && isNonEmptyString(workflowAsk.control)
      ? workflowAsk.control
      : undefined;
  if (workflowAsk !== undefined && control === undefined) return undefined;
  if (runId !== undefined && !isNonEmptyString(runId)) return undefined;
  const validReceipts =
    isObject(receipts) && Object.values(receipts).every((id) => typeof id === "string")
      ? (receipts as Record<string, string>)
      : undefined;
  return {
    childContinuationToken,
    ...(inputSource !== undefined && { inputSource }),
    ...(childSessionInbox !== undefined && { childSessionInbox }),
    ...(parsedRemote !== undefined && { remote: parsedRemote }),
    ...(control !== undefined && { workflowAsk: { control } }),
    ...(runId !== undefined && { runId }),
    ...(validReceipts !== undefined && { receipts: validReceipts }),
  };
}

function parseRemoteAgentBinding(
  value: unknown,
): (RemoteAgentBinding & { readonly sessionId: string }) | undefined {
  if (!isObject(value)) return undefined;
  const { name, url, resolverId, forwardPrincipal, sessionId, dynamicBinding, earlierProtocol } =
    value;
  if (!isNonEmptyString(name) || !isNonEmptyString(url) || !isNonEmptyString(sessionId)) {
    return undefined;
  }
  if (resolverId !== undefined && !isNonEmptyString(resolverId)) return undefined;
  if (forwardPrincipal !== undefined && typeof forwardPrincipal !== "boolean") return undefined;
  if (
    earlierProtocol !== undefined &&
    (typeof earlierProtocol !== "number" || !Number.isInteger(earlierProtocol))
  ) {
    return undefined;
  }
  return {
    name,
    url,
    sessionId,
    ...(resolverId !== undefined && { resolverId }),
    ...(forwardPrincipal !== undefined && { forwardPrincipal }),
    ...(dynamicBinding !== undefined && { dynamicBinding: dynamicBinding as JsonValue }),
    ...(earlierProtocol !== undefined && { earlierProtocol }),
  };
}
