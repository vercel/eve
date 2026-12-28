import { createHook, getWorkflowMetadata, sleep } from "@workflow/core";
import {
  parseLegacyV30Handoff,
  type LegacyV30HandoffInput,
} from "#backcompat/v30-handoff/index.js";
import type { CodeUpgradePort } from "#context/core-host.js";
import { DURABLE_SESSION_VERSION } from "#execution/durable-session-read.js";
import type { DurableSessionState } from "#execution/durable-session-store.js";
import { createSessionInbox, type SessionInboxHandle } from "#execution/session-inbox/inbox.js";
import type { WorkflowEntryResult } from "#execution/session/entry-input.js";
import {
  runPreparedSession,
  type SessionBoot,
  type SessionHost,
} from "#execution/session/program.js";
import type { SessionTimeoutControl } from "#execution/session/timeout.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { claimHookOwnership, isHookConflictError } from "#hosts/workflow/runtime/hook-ownership.js";
import {
  completeCodeUpgradeAnchorStep,
  confirmCodeUpgradeStep,
  forwardCodeUpgradePayloadsStep,
  reportLegacyActivationStep,
  startCodeUpgradeSuccessorStep,
} from "#hosts/workflow/session/code-upgrade-steps.js";
import { createSessionTimeoutControl } from "#hosts/workflow/session/timeout-control.js";
import { workflowInboxTransport } from "#hosts/workflow/session-inbox/workflow-transport.js";
import { recordCodeUpgradeCompleted, writeCodeUpgradeState } from "#kernel/upgrade.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";
import { sessionCommandHookToken } from "#shared/session-inbox-address.js";

const UPGRADE_CONFIRM_TIMEOUT_MS = 30_000;

export interface WorkflowUpgradeInput {
  readonly admittedDeliveryKeys: readonly string[];
  readonly anchorToken: string;
  readonly claimedTokens: readonly string[];
  readonly confirmToken: string;
  readonly history: HarnessModelMessage[];
  readonly remainingTimeoutMs?: number | false;
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly serializedContext: Record<string, unknown>;
  readonly sessionId: string;
  readonly sessionState: DurableSessionState;
  readonly sessionWritable: WritableStream<Uint8Array>;
}

export function isWorkflowUpgradeEntry(
  input: unknown,
): input is { readonly upgrade: WorkflowUpgradeInput } {
  return (
    typeof input === "object" &&
    input !== null &&
    "upgrade" in input &&
    typeof (input as { readonly upgrade?: unknown }).upgrade === "object" &&
    (input as { readonly upgrade?: unknown }).upgrade !== null
  );
}

export function workflowAnchorToken(sessionId: string): string {
  return `eve:session:${sessionId}:anchor`;
}

export function createWorkflowCodeUpgradePort(input: {
  readonly anchorToken: string;
  readonly inbox: SessionInboxHandle;
  readonly onBeforeTransfer?: () => void;
  readonly onUpgraded: () => void;
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly sessionId: string;
  readonly sessionTimeoutControl?: SessionTimeoutControl;
  readonly sessionWritable: WritableStream<Uint8Array>;
}): NonNullable<SessionHost["codeUpgrade"]> {
  let attempt = 0;
  return (snapshot): CodeUpgradePort => ({
    currentRevision: "",
    transferCost: "transfer",
    async upgrade(targetRevision) {
      attempt += 1;
      const runId = getWorkflowMetadata().workflowRunId;
      const confirmToken = `eve:session:${input.sessionId}:upgrade:${runId}:${attempt}`;
      const live = snapshot();
      input.onBeforeTransfer?.();
      const endTransfer = input.inbox.beginTransfer?.();
      using confirm = createHook<{ readonly ok: boolean }>({ token: confirmToken });
      const started = await startCodeUpgradeSuccessorStep({
        retention: input.retention,
        targetRevision,
        upgrade: {
          admittedDeliveryKeys: live.admittedDeliveryKeys,
          anchorToken: input.anchorToken,
          claimedTokens: live.claimedTokens,
          confirmToken,
          history: live.history,
          remainingTimeoutMs: live.remainingTimeoutMs,
          retention: input.retention,
          serializedContext: live.serializedContext,
          sessionId: input.sessionId,
          sessionState: live.sessionState,
          sessionWritable: input.sessionWritable,
        },
      });
      if (started.kind !== "started") {
        endTransfer?.();
        return "retained";
      }
      const confirmation = await Promise.race([
        confirm.then((value) => value),
        sleep(UPGRADE_CONFIRM_TIMEOUT_MS).then(() => undefined),
      ]);
      if (confirmation?.ok !== true) {
        endTransfer?.();
        return "retained";
      }
      const buffered = input.inbox.drain();
      if (buffered.length > 0) {
        await forwardCodeUpgradePayloadsStep({ payloads: buffered, sessionId: input.sessionId });
      }
      await input.sessionTimeoutControl?.dispose().catch(() => undefined);
      input.onUpgraded();
      return "upgraded";
    },
  });
}

export async function runWorkflowUpgradeSuccessor(
  upgrade: WorkflowUpgradeInput,
  makeHost: (boot: SessionBoot, inbox: SessionInboxHandle, onUpgraded: () => void) => SessionHost,
): Promise<WorkflowEntryResult> {
  if (upgrade.sessionState.version !== DURABLE_SESSION_VERSION) {
    await confirmCodeUpgradeStep({ confirmToken: upgrade.confirmToken, ok: false });
    return { output: "" };
  }
  const inbox = createSessionInbox(workflowInboxTransport(upgrade.sessionId));
  const tokens = [sessionCommandHookToken(upgrade.sessionId), ...upgrade.claimedTokens];
  try {
    await inbox.claimSessionHooks(tokens, { force: true });
  } catch {
    await inbox.dispose().catch(() => undefined);
    await confirmCodeUpgradeStep({ confirmToken: upgrade.confirmToken, ok: false });
    return { output: "" };
  }
  await confirmCodeUpgradeStep({ confirmToken: upgrade.confirmToken, ok: true });
  const upgradedState: DurableSessionState = {
    ...upgrade.sessionState,
    snapshot: {
      ...upgrade.sessionState.snapshot,
      session: {
        ...upgrade.sessionState.snapshot.session,
        state: writeCodeUpgradeState(
          upgrade.sessionState.snapshot.session.state,
          recordCodeUpgradeCompleted(Date.now()),
        ),
      },
    },
  };
  const sessionTimeoutControl =
    upgrade.remainingTimeoutMs === undefined || upgrade.remainingTimeoutMs === false
      ? undefined
      : createSessionTimeoutControl({
          ...(upgrade.retention !== undefined && { retention: upgrade.retention }),
          sessionId: upgrade.sessionId,
          timeoutMs: upgrade.remainingTimeoutMs,
        });
  const boot: SessionBoot = {
    admittedDeliveryKeys: upgrade.admittedDeliveryKeys,
    caller: undefined,
    history: upgrade.history,
    onComplete: async (result) => {
      await completeCodeUpgradeAnchorStep({ anchorToken: upgrade.anchorToken, result });
    },
    ...(upgrade.retention !== undefined && { retention: upgrade.retention }),
    serializedContext: upgrade.serializedContext,
    sessionId: upgrade.sessionId,
    sessionState: upgradedState,
    sessionTimeoutControl,
    sessionWritable: upgrade.sessionWritable,
    start: { kind: "parked" },
  };
  let transferredAgain = false;
  const result = await runPreparedSession(
    boot,
    inbox,
    makeHost(boot, inbox, () => {
      transferredAgain = true;
    }),
  );
  return transferredAgain ? { output: "" } : result;
}

export async function runLegacyV30HandoffSuccessor(
  input: LegacyV30HandoffInput,
  makeHost: (
    boot: SessionBoot,
    inbox: SessionInboxHandle,
    onUpgraded: () => void,
    anchorToken: string,
  ) => SessionHost,
): Promise<WorkflowEntryResult> {
  if (input.attemptKey !== undefined) {
    try {
      await claimHookOwnership(
        createHook<never>({
          minRetention: "7d",
          token: `eve:handoff:lease:${input.attemptKey}`,
        } as Parameters<typeof createHook>[0]),
      );
    } catch (error) {
      if (isHookConflictError(error)) return { output: "" };
      await reportLegacyActivationStep({
        activationToken: input.activationToken,
        verdict: { error: String(error), kind: "failed", payloads: [] },
      });
      return { output: "" };
    }
  }
  const parsed = parseLegacyV30Handoff(input, Date.now());
  if (parsed === undefined) {
    await reportLegacyActivationStep({
      activationToken: input.activationToken,
      verdict: { kind: "incompatible", payloads: [], reason: "checkpoint-version" },
    });
    return { output: "" };
  }
  const inbox = createSessionInbox(workflowInboxTransport(parsed.sessionId));
  try {
    await inbox.claimSessionHooks(parsed.hookTokens, { force: true });
  } catch (error) {
    const claimedHooks = (inbox.claimedTokens?.().length ?? 0) > 0;
    await inbox.dispose().catch(() => undefined);
    await reportLegacyActivationStep({
      activationToken: input.activationToken,
      verdict: {
        ...(claimedHooks && { claimedHooks }),
        error: String(error),
        kind: "failed",
        payloads: [],
        runId: getWorkflowMetadata().workflowRunId,
      },
    });
    return { output: "" };
  }
  const upgradedState: DurableSessionState = {
    ...parsed.sessionState,
    snapshot: {
      ...parsed.sessionState.snapshot,
      session: {
        ...parsed.sessionState.snapshot.session,
        state: writeCodeUpgradeState(
          parsed.sessionState.snapshot.session.state,
          recordCodeUpgradeCompleted(Date.now()),
        ),
      },
    },
  };
  const sessionTimeoutControl =
    parsed.remainingTimeoutMs === undefined || parsed.remainingTimeoutMs === false
      ? undefined
      : createSessionTimeoutControl({
          ...(parsed.retention !== undefined && { retention: parsed.retention }),
          sessionId: parsed.sessionId,
          timeoutMs: parsed.remainingTimeoutMs,
        });
  const boot: SessionBoot = {
    admittedDeliveryKeys: parsed.admittedDeliveryKeys,
    caller: undefined,
    ...(parsed.capabilities !== undefined && { capabilities: parsed.capabilities }),
    history: parsed.history,
    onComplete: async (result) => {
      await completeCodeUpgradeAnchorStep({ anchorToken: parsed.anchorToken, result });
    },
    ...(parsed.retention !== undefined && { retention: parsed.retention }),
    serializedContext: parsed.serializedContext,
    sessionId: parsed.sessionId,
    sessionState: upgradedState,
    sessionTimeoutControl,
    sessionWritable: parsed.sessionWritable,
    start:
      parsed.delivery !== undefined ? { input: parsed.delivery, kind: "turn" } : { kind: "parked" },
  };
  let transferredAgain = false;
  const result = await runPreparedSession(
    boot,
    inbox,
    makeHost(
      boot,
      inbox,
      () => {
        transferredAgain = true;
      },
      parsed.anchorToken,
    ),
  );
  return transferredAgain ? { output: "" } : result;
}
