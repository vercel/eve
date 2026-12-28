import { createHook, getWorkflowMetadata, sleep } from "@workflow/core";
import {
  parseLegacyV30Handoff,
  type LegacyV30HandoffInput,
} from "#backcompat/v30-handoff/index.js";
import type { DeliverHookPayload, SessionCapabilities } from "#channel/types.js";
import type { CodeUpgradePort } from "#context/core-host.js";
import { DURABLE_SESSION_VERSION } from "#execution/durable-session-read.js";
import {
  replaceDurableSessionSnapshot,
  type DurableSessionState,
} from "#execution/durable-session-store.js";
import { createSessionInbox, type SessionInboxHandle } from "#execution/session-inbox/inbox.js";
import type { WorkflowEntryResult } from "#execution/session/entry-input.js";
import {
  runPreparedSession,
  type SessionBoot,
  type SessionHost,
} from "#execution/session/program.js";
import type { SessionTimeoutControl, SessionTimeoutSnapshot } from "#execution/session/timeout.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { claimHookOwnership, isHookConflictError } from "#hosts/workflow/runtime/hook-ownership.js";
import {
  forwardCodeUpgradePayloadsStep,
  isCodeUpgradeConfirmOpenStep,
  resumeCodeUpgradeHookStep,
  startCodeUpgradeSuccessorStep,
} from "#hosts/workflow/session/code-upgrade-steps.js";
import { createSessionTimeoutControl } from "#hosts/workflow/session/timeout-control.js";
import { workflowSessionHost } from "#hosts/workflow/session/workflow-host.js";
import { workflowInboxTransport } from "#hosts/workflow/session-inbox/workflow-transport.js";
import { recordCodeUpgradeCompleted, writeCodeUpgradeState } from "#kernel/upgrade.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";
import { isObject } from "#shared/guards.js";
import { sessionCommandHookToken } from "#shared/session-inbox-address.js";

const UPGRADE_CONFIRM_TIMEOUT_MS = 30_000;

export interface WorkflowUpgradeInput {
  readonly admittedDeliveryKeys: readonly string[];
  readonly anchorToken: string;
  readonly capabilities?: SessionCapabilities;
  readonly claimedTokens: readonly string[];
  readonly confirmToken: string;
  readonly history: HarnessModelMessage[];
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly serializedContext: Record<string, unknown>;
  readonly sessionId: string;
  readonly sessionState: DurableSessionState;
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly timeout?: SessionTimeoutSnapshot;
}

export function isWorkflowUpgradeEntry(
  input: unknown,
): input is { readonly upgrade: WorkflowUpgradeInput } {
  return isObject(input) && isObject(input.upgrade);
}

export function workflowAnchorToken(sessionId: string): string {
  return `eve:session:${sessionId}:anchor`;
}

async function claimAliasesThenStable(
  inbox: SessionInboxHandle,
  sessionId: string,
  tokens: readonly string[],
): Promise<void> {
  const stableToken = sessionCommandHookToken(sessionId);
  const aliases = tokens.filter((token) => token !== stableToken);
  if (aliases.length > 0) await inbox.claimSessionHooks(aliases, { force: true });
  await inbox.claimSessionHook(stableToken, { force: true });
}

export function workflowCodeUpgradeHost(
  boot: Pick<
    SessionBoot,
    "capabilities" | "retention" | "sessionId" | "sessionTimeoutControl" | "sessionWritable"
  >,
  inbox: SessionInboxHandle,
  options: {
    readonly anchorToken: string;
    readonly onBeforeTransfer?: () => void;
    readonly onUpgraded: () => void;
  },
): SessionHost {
  let attempt = 0;
  return workflowSessionHost(boot, {
    codeUpgrade: (snapshot): CodeUpgradePort => ({
      currentRevision: "",
      transferCost: "transfer",
      async upgrade(targetRevision) {
        attempt += 1;
        const runId = getWorkflowMetadata().workflowRunId;
        const confirmToken = `eve:session:${boot.sessionId}:upgrade:${runId}:${attempt}`;
        const live = snapshot();
        options.onBeforeTransfer?.();
        const endTransfer = inbox.beginTransfer?.();
        using confirm = createHook<{ readonly ok: boolean }>({ token: confirmToken });
        const started = await startCodeUpgradeSuccessorStep({
          retention: boot.retention,
          targetRevision,
          upgrade: {
            admittedDeliveryKeys: live.admittedDeliveryKeys,
            anchorToken: options.anchorToken,
            ...(boot.capabilities !== undefined && { capabilities: boot.capabilities }),
            claimedTokens: live.claimedTokens,
            confirmToken,
            history: live.history,
            retention: boot.retention,
            serializedContext: live.serializedContext,
            sessionId: boot.sessionId,
            sessionState: live.sessionState,
            sessionWritable: boot.sessionWritable,
            ...(live.timeout !== undefined && { timeout: live.timeout }),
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
        const takenOver =
          confirmation?.ok === true ||
          (confirmation === undefined &&
            inbox.hasForceClaimed?.(sessionCommandHookToken(boot.sessionId)) === true);
        if (!takenOver) {
          await inbox.reclaimForceClaimed?.().catch(() => undefined);
          endTransfer?.();
          return "retained";
        }
        const buffered = inbox.drain();
        if (buffered.length > 0) {
          await forwardCodeUpgradePayloadsStep({
            payloads: buffered,
            sessionId: boot.sessionId,
          }).catch(() => undefined);
        }
        await boot.sessionTimeoutControl?.dispose().catch(() => undefined);
        options.onUpgraded();
        return "upgraded";
      },
    }),
  });
}

async function runUpgradedSuccessor(input: {
  readonly admittedDeliveryKeys: readonly string[];
  readonly anchorToken: string;
  readonly capabilities?: SessionCapabilities;
  readonly delivery?: DeliverHookPayload;
  readonly history: HarnessModelMessage[];
  readonly inbox: SessionInboxHandle;
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly serializedContext: Record<string, unknown>;
  readonly sessionId: string;
  readonly sessionState: DurableSessionState;
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly timeoutControl: SessionTimeoutControl | undefined;
}): Promise<WorkflowEntryResult> {
  const upgradedState = replaceDurableSessionSnapshot({
    session: {
      ...input.sessionState.snapshot.session,
      state: writeCodeUpgradeState(
        input.sessionState.snapshot.session.state,
        recordCodeUpgradeCompleted(Date.now()),
      ),
    },
    state: input.sessionState,
  });
  const boot: SessionBoot = {
    admittedDeliveryKeys: input.admittedDeliveryKeys,
    caller: undefined,
    ...(input.capabilities !== undefined && { capabilities: input.capabilities }),
    history: input.history,
    onComplete: async (result) => {
      await resumeCodeUpgradeHookStep(input.anchorToken, result);
    },
    retireIdleTasks: true,
    ...(input.retention !== undefined && { retention: input.retention }),
    serializedContext: input.serializedContext,
    sessionId: input.sessionId,
    sessionState: upgradedState,
    sessionTimeoutControl: input.timeoutControl,
    sessionWritable: input.sessionWritable,
    start:
      input.delivery !== undefined ? { input: input.delivery, kind: "turn" } : { kind: "parked" },
  };
  let transferredAgain = false;
  const result = await runPreparedSession(
    boot,
    input.inbox,
    workflowCodeUpgradeHost(boot, input.inbox, {
      anchorToken: input.anchorToken,
      onUpgraded: () => {
        transferredAgain = true;
      },
    }),
  );
  return transferredAgain ? { output: "" } : result;
}

export async function runWorkflowUpgradeSuccessor(
  upgrade: WorkflowUpgradeInput,
): Promise<WorkflowEntryResult> {
  if (upgrade.sessionState.version !== DURABLE_SESSION_VERSION) {
    await resumeCodeUpgradeHookStep(upgrade.confirmToken, { ok: false });
    return { output: "" };
  }
  if (!(await isCodeUpgradeConfirmOpenStep(upgrade.confirmToken))) {
    return { output: "" };
  }
  const inbox = createSessionInbox(workflowInboxTransport(upgrade.sessionId));
  try {
    await claimAliasesThenStable(inbox, upgrade.sessionId, upgrade.claimedTokens);
  } catch {
    await inbox.dispose().catch(() => undefined);
    await resumeCodeUpgradeHookStep(upgrade.confirmToken, { ok: false });
    return { output: "" };
  }
  await resumeCodeUpgradeHookStep(upgrade.confirmToken, { ok: true }).catch(() => undefined);
  const timeoutControl =
    upgrade.timeout === undefined
      ? undefined
      : createSessionTimeoutControl({
          ...(upgrade.timeout.deadline !== undefined && {
            deadline: new Date(upgrade.timeout.deadline),
          }),
          ...(upgrade.retention !== undefined && { retention: upgrade.retention }),
          sessionId: upgrade.sessionId,
          timeoutMs: upgrade.timeout.timeoutMs,
        });
  return await runUpgradedSuccessor({
    admittedDeliveryKeys: upgrade.admittedDeliveryKeys,
    anchorToken: upgrade.anchorToken,
    ...(upgrade.capabilities !== undefined && { capabilities: upgrade.capabilities }),
    history: upgrade.history,
    inbox,
    retention: upgrade.retention,
    serializedContext: upgrade.serializedContext,
    sessionId: upgrade.sessionId,
    sessionState: upgrade.sessionState,
    sessionWritable: upgrade.sessionWritable,
    timeoutControl,
  });
}

export async function runLegacyV30HandoffSuccessor(
  input: LegacyV30HandoffInput,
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
      await resumeCodeUpgradeHookStep(input.activationToken, {
        error: String(error),
        kind: "failed",
        payloads: [],
      });
      return { output: "" };
    }
  }
  const parsed = parseLegacyV30Handoff(input);
  if (parsed === undefined) {
    await resumeCodeUpgradeHookStep(input.activationToken, {
      kind: "incompatible",
      payloads: [],
      reason: "checkpoint-version",
    });
    return { output: "" };
  }
  const inbox = createSessionInbox(workflowInboxTransport(parsed.sessionId));
  try {
    await claimAliasesThenStable(inbox, parsed.sessionId, parsed.hookTokens);
  } catch (error) {
    const claimedHooks = (inbox.claimedTokens?.().length ?? 0) > 0;
    await inbox.dispose().catch(() => undefined);
    await resumeCodeUpgradeHookStep(input.activationToken, {
      ...(claimedHooks && { claimedHooks }),
      error: String(error),
      kind: "failed",
      payloads: [],
      runId: getWorkflowMetadata().workflowRunId,
    });
    return { output: "" };
  }
  const timeoutControl =
    parsed.timeoutMs === undefined || parsed.timeoutMs === false
      ? undefined
      : createSessionTimeoutControl({
          ...(parsed.timeoutDeadline !== undefined && { deadline: parsed.timeoutDeadline }),
          ...(parsed.retention !== undefined && { retention: parsed.retention }),
          sessionId: parsed.sessionId,
          timeoutMs: parsed.timeoutMs,
        });
  return await runUpgradedSuccessor({
    admittedDeliveryKeys: parsed.admittedDeliveryKeys,
    anchorToken: parsed.anchorToken,
    capabilities: parsed.capabilities,
    delivery: parsed.delivery,
    history: parsed.history,
    inbox,
    retention: parsed.retention,
    serializedContext: parsed.serializedContext,
    sessionId: parsed.sessionId,
    sessionState: parsed.sessionState,
    sessionWritable: parsed.sessionWritable,
    timeoutControl,
  });
}
