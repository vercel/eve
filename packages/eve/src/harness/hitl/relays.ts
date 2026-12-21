import type { RequesterIdentity } from "#approval/requester-only.js";
import type { RelayRoute, RemoteAgentBinding } from "#shared/session-types.js";
import { isNonEmptyString, isObject } from "#shared/guards.js";
import { definedFields } from "#shared/objects.js";
import type { JsonValue } from "#shared/json.js";
import { isSessionInboxAddress } from "#shared/session-inbox-address.js";

export interface WorkflowAskRoute {
  readonly control: string;
  readonly requester?: RequesterIdentity | null;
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
  if (
    (inputSource !== undefined && !isNonEmptyString(inputSource)) ||
    (childSessionInbox !== undefined && !isSessionInboxAddress(childSessionInbox)) ||
    (runId !== undefined && !isNonEmptyString(runId))
  ) {
    return undefined;
  }
  const parsedRemote = remote === undefined ? undefined : parseRemoteAgentBinding(remote);
  if (remote !== undefined && parsedRemote === undefined) return undefined;
  const parsedWorkflowAsk =
    workflowAsk === undefined ? undefined : parseWorkflowAskRoute(workflowAsk);
  if (workflowAsk !== undefined && parsedWorkflowAsk === undefined) return undefined;
  const validReceipts =
    isObject(receipts) && Object.values(receipts).every((id) => typeof id === "string")
      ? (receipts as Record<string, string>)
      : undefined;
  return definedFields({
    childContinuationToken,
    childSessionInbox,
    inputSource,
    receipts: validReceipts,
    remote: parsedRemote,
    runId,
    workflowAsk: parsedWorkflowAsk,
  });
}

function parseWorkflowAskRoute(value: unknown): WorkflowAskRoute | undefined {
  if (!isObject(value) || !isNonEmptyString(value.control)) return undefined;
  const { control, requester } = value;
  if (requester === undefined) return { control };
  if (requester === null) return { control, requester: null };
  const parsedRequester = parseRequesterIdentity(requester);
  return parsedRequester === undefined ? undefined : { control, requester: parsedRequester };
}

function parseRequesterIdentity(value: unknown): RequesterIdentity | undefined {
  if (!isObject(value)) return undefined;
  const { authenticator, issuer, principalId, principalType } = value;
  if (
    !isNonEmptyString(authenticator) ||
    !isNonEmptyString(principalId) ||
    !isNonEmptyString(principalType) ||
    (issuer !== undefined && typeof issuer !== "string")
  ) {
    return undefined;
  }
  return definedFields({ authenticator, issuer, principalId, principalType });
}

function parseRemoteAgentBinding(
  value: unknown,
): (RemoteAgentBinding & { readonly sessionId: string }) | undefined {
  if (!isObject(value)) return undefined;
  const { name, url, resolverId, forwardPrincipal, sessionId, dynamicBinding, earlierProtocol } =
    value;
  if (
    !isNonEmptyString(name) ||
    !isNonEmptyString(url) ||
    !isNonEmptyString(sessionId) ||
    (resolverId !== undefined && !isNonEmptyString(resolverId)) ||
    (forwardPrincipal !== undefined && typeof forwardPrincipal !== "boolean") ||
    (earlierProtocol !== undefined &&
      (typeof earlierProtocol !== "number" || !Number.isInteger(earlierProtocol)))
  ) {
    return undefined;
  }
  return definedFields({
    dynamicBinding: dynamicBinding as JsonValue,
    earlierProtocol,
    forwardPrincipal,
    name,
    resolverId,
    sessionId,
    url,
  });
}
