import type {
  DeliverHookPayload,
  RunInput,
  SessionAuthContext,
  SessionCapabilities,
  SessionCommand,
} from "#channel/types.js";
import { readSerializedSessionSchedule } from "#context/session-schedule.js";
import { ScheduleNamespaceKey } from "#context/keys.js";
import { closeSessionStreamStep } from "#hosts/workflow/runtime/close-session-stream-step.js";
import { createInitialSessionValues } from "#execution/initial-session-values.js";
import { hasDelegatedSessionContext } from "#execution/delegated-session-context.js";
import { readChannelRequestId, readRootSessionId } from "#execution/eve-workflow-attributes.js";
import { isHookConflictError } from "#hosts/workflow/runtime/hook-ownership.js";
import {
  SESSION_INBOX_CONTEXT_KEY,
  sessionCommandHookToken,
} from "#shared/session-inbox-address.js";
import {
  createSessionInbox,
  type InboxHook,
  type SessionInboxHandle,
  type SessionInboxTransport,
} from "#execution/session-inbox/inbox.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { failSession, type SessionBoot } from "#execution/session/program.js";
import { DEFAULT_SESSION_TIMEOUT_MS } from "#execution/session/timeout.js";
import type { SessionTimeoutControl, SessionTimeouts } from "#execution/session/timeout.js";
import { createTurnControl, type TurnControl } from "#execution/session/turn-control.js";
import { SESSION_CALLBACK_CONTEXT_KEY_NAME } from "#context/key-names.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import { resolveLocalInitialTurnCaller } from "#subagents/initial-caller.js";
import { resolveInitialTurnCallerStep } from "#hosts/workflow/subagents/parent-notification.js";

export interface BootOutcome {
  readonly inbox: SessionInboxHandle;
  readonly session: SessionBoot;
}

export function stampSessionIdentity(
  serializedContext: Record<string, unknown>,
  sessionId: string,
): Record<string, unknown> {
  return {
    ...serializedContext,
    "eve.sessionId": sessionId,
    [SESSION_INBOX_CONTEXT_KEY]: { sessionId },
  };
}

interface OwnedInitialSession {
  readonly kind: "owned";
  readonly timeoutControl: SessionTimeoutControl | undefined;
  readonly turnControl: TurnControl;
}

type InitialOwnerPreparation = OwnedInitialSession | { readonly kind: "alias-conflict" };

async function prepareInitialOwner(
  inbox: SessionInboxHandle,
  input: {
    readonly continuationToken: string;
    readonly retention?: AgentWorkflowRetentionDefinition;
    readonly sessionCreation: Promise<unknown>;
    readonly sessionId: string;
    readonly sessionTimeoutMs: number | false;
    readonly startClaim: InitialWorkflowEntryInput["startClaim"];
    readonly timeouts: SessionTimeouts;
  },
): Promise<InitialOwnerPreparation> {
  const owner: OwnedInitialSession = {
    kind: "owned",
    timeoutControl: input.timeouts({
      ...(input.retention !== undefined && { retention: input.retention }),
      sessionId: input.sessionId,
      timeoutMs: input.sessionTimeoutMs,
    }),
    turnControl: createTurnControl(),
  };
  const claim = { confirmAfter: input.sessionCreation };
  const [stableClaim, aliasClaim] = await Promise.allSettled([
    inbox.claimSessionHook(
      sessionCommandHookToken(input.sessionId),
      input.startClaim === "inbox" ? { ...claim, claimedAtStart: true } : claim,
    ),
    input.continuationToken === ""
      ? Promise.resolve()
      : inbox.claimSessionHook(
          input.continuationToken,
          input.startClaim === "continuation" ? { ...claim, claimedAtStart: true } : claim,
        ),
  ]);
  if (stableClaim.status === "rejected") throw stableClaim.reason;
  if (aliasClaim.status === "rejected") {
    if (isHookConflictError(aliasClaim.reason)) return { kind: "alias-conflict" };
    throw aliasClaim.reason;
  }
  return owner;
}

export interface InitialOwnerPorts<Hook extends InboxHook = InboxHook> {
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly inboxTransport: SessionInboxTransport<Hook>;
  readonly timeouts: SessionTimeouts;
  settleContinuationConflict(input: {
    readonly command: Extract<SessionCommand, { readonly kind: "send" }>;
    readonly continuationToken: string;
  }): Promise<void>;
}

export async function bootInitialOwner<Hook extends InboxHook>(
  input: InitialWorkflowEntryInput,
  sessionId: string,
  ports: InitialOwnerPorts<Hook>,
): Promise<BootOutcome | undefined> {
  const serializedContext = stampSessionIdentity(input.serializedContext, sessionId);
  const { sessionWritable } = ports;
  const inbox = createSessionInbox(ports.inboxTransport);
  const sessionTimeoutMs = input.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS;
  const continuationToken = (serializedContext["eve.continuationToken"] as string) || "";
  try {
    const history = input.input.message === undefined ? input.input.history : undefined;
    const created = createInitialSessionValues({
      continuationToken,
      history,
      outputSchema: input.input.outputSchema,
      rootSessionId: readRootSessionId(serializedContext),
      sessionId,
    });
    const callerPromise =
      serializedContext[SESSION_CALLBACK_CONTEXT_KEY_NAME] !== undefined
        ? resolveInitialTurnCallerStep({ serializedContext })
        : Promise.resolve(
            hasDelegatedSessionContext(serializedContext)
              ? resolveLocalInitialTurnCaller(serializedContext)
              : undefined,
          );
    const [preparedResult, callerResult] = await Promise.allSettled([
      prepareInitialOwner(inbox, {
        continuationToken,
        ...(input.retention !== undefined && { retention: input.retention }),
        sessionCreation: Promise.resolve(created),
        sessionId,
        sessionTimeoutMs,
        startClaim: input.startClaim,
        timeouts: ports.timeouts,
      }),
      callerPromise,
    ]);
    if (preparedResult.status === "rejected") throw preparedResult.reason;
    if (callerResult.status === "rejected") throw callerResult.reason;
    const prepared = preparedResult.value;
    const caller = callerResult.value;
    if (
      prepared.kind === "alias-conflict" ||
      (continuationToken !== "" &&
        !inbox.claimedTokens.includes(continuationToken) &&
        !inbox.hasPending())
    ) {
      if (input.continuationConflictCommand !== undefined) {
        const conflict = { command: input.continuationConflictCommand, continuationToken };
        await ports.settleContinuationConflict(conflict);
      }
      await inbox.dispose();
      await closeSessionStreamStep({ sessionWritable });
      return undefined;
    }
    return {
      inbox,
      session: {
        admittedDeliveryKeys: input.idempotencyKey === undefined ? [] : [input.idempotencyKey],
        anchor: { kind: "self" },
        caller,
        capabilities: serializedContext["eve.capabilities"] as SessionCapabilities | undefined,
        deploymentId: input.ownerDeploymentId,
        history: created.history,
        start:
          input.input.message === undefined
            ? { kind: "first-message" }
            : { input: createInitialDelivery(input, serializedContext), kind: "turn" },
        initialTurnControl: prepared.turnControl,
        retention: input.retention,
        serializedContext,
        sessionId,
        sessionState: created.state,
        sessionTimeoutControl: prepared.timeoutControl,
        sessionTimeoutMs,
        sessionWritable,
      },
    };
  } catch (error) {
    await inbox.dispose();
    return await failSession({
      error,
      serializedContext,
      sessionId,
      sessionState: undefined,
      sessionWritable,
    });
  }
}

function createInitialDelivery(
  input: InitialWorkflowEntryInput,
  serializedContext: Record<string, unknown>,
): DeliverHookPayload | undefined {
  if (input.input.message === undefined) return undefined;
  const rawNamespace = serializedContext[ScheduleNamespaceKey.name];
  const scheduleNamespace = typeof rawNamespace === "string" ? rawNamespace : undefined;
  return {
    auth: serializedContext["eve.auth"] as SessionAuthContext | null | undefined,
    idempotencyKey: input.idempotencyKey,
    schedule: readSerializedSessionSchedule(serializedContext),
    ...(scheduleNamespace !== undefined && { scheduleNamespace }),
    deliveryMetadata:
      serializedContext["eve.channelDelivery"] === undefined
        ? undefined
        : [
            {
              ...(serializedContext["eve.channelDelivery"] as NonNullable<RunInput["delivery"]>),
              payloadIndex: 0,
            },
          ],
    kind: "deliver",
    payloads: [
      attachClientContext(
        attachInputText(
          {
            message: input.input.message,
            ...(input.input.metadata !== undefined && { metadata: input.input.metadata }),
            context: input.input.context,
            history: input.input.history,
            outputSchema: input.input.outputSchema,
            state: input.input.state,
          },
          readInputText(input.input),
        ),
        readClientContext(input.input),
      ),
    ],
    requestId: readChannelRequestId(serializedContext),
  };
}
