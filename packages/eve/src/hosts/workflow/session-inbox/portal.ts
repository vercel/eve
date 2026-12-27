import { HookNotFoundError } from "@workflow/errors";
import { startHookId, type World } from "@workflow/world";
import { createLogger, formatError } from "#context/logging.js";
import {
  EVE_DIRECT_REPLY_ATTRIBUTE,
  EVE_HANDOFF_PORTAL_ATTRIBUTE,
  EVE_PREWARM_ATTRIBUTE,
  EVE_SESSION_ATTRIBUTE,
  EVE_TYPE_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import type {
  HandoffPortalDescriptor,
  HandoffPortalHookHandle,
  HandoffPortalMessage,
  HandoffPortalWorkflowEntryInput,
} from "#execution/session/entry-input.js";
import {
  cancelRun,
  resumeHook,
  start,
  type Hook,
  type StartOptionsWithoutDeploymentId,
} from "#hosts/workflow/runtime/runtime.js";
import {
  captureCreatedRun,
  withWorkflowStartContext,
  type CapturedRunSeed,
} from "#hosts/workflow/runtime/start-claim.js";
import { resolveWorkflowVmForStart } from "#hosts/workflow/runtime/vm-mode.js";
import { workflowEntryReference } from "#hosts/workflow/runtime/workflow-references.js";
import { installedEveVersion } from "#hosts/workflow/session-inbox/runnable-owner.js";
import type {
  AgentWorkflowRetentionDefinition,
  AgentWorkflowVmDefinition,
} from "#shared/agent-definition.js";
import { isObject } from "#shared/guards.js";
import { isRunInactive } from "#shared/run-errors.js";

const log = createLogger("execution.handoff-portal");

const PORTAL_CAPABLE_DEPLOYMENTS_LIMIT = 1_000;
const PORTAL_CAPABLE_FALSE_TTL_MS = 60_000;

type PortalCapabilityCacheEntry =
  | { readonly capable: true }
  | { readonly capable: false; readonly expiresAt: number };

const portalCapableDeployments = new Map<string, PortalCapabilityCacheEntry>();
const pendingPortalCapabilityProbes = new Map<string, Promise<void>>();

function readCachedPortalCapability(deploymentId: string): boolean | undefined {
  const entry = portalCapableDeployments.get(deploymentId);
  if (entry === undefined) return undefined;
  if (entry.capable) return true;
  if (Date.now() >= entry.expiresAt) {
    portalCapableDeployments.delete(deploymentId);
    return undefined;
  }
  return false;
}

function writeCachedPortalCapability(
  deploymentId: string,
  entry: PortalCapabilityCacheEntry,
): void {
  portalCapableDeployments.delete(deploymentId);
  if (portalCapableDeployments.size >= PORTAL_CAPABLE_DEPLOYMENTS_LIMIT) {
    const oldest = portalCapableDeployments.keys().next();
    if (oldest.done !== true) portalCapableDeployments.delete(oldest.value);
  }
  portalCapableDeployments.set(deploymentId, entry);
}

export interface HandoffPortalStartOptions {
  readonly resolve?: () => Promise<
    | {
        readonly retention?: AgentWorkflowRetentionDefinition;
        readonly workflowVm?: AgentWorkflowVmDefinition;
      }
    | undefined
  >;
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly sessionId?: string;
  readonly workflowVm?: AgentWorkflowVmDefinition;
}

export interface PreparedHandoffPortal {
  readonly portal: HandoffPortalDescriptor;
  readonly settled: Promise<void>;
}

export function isPortalCapableWorld(world: Pick<World, "capabilities">): boolean {
  return (
    world.capabilities?.deploymentAffinity === true &&
    world.capabilities.atomicStartHook?.active === true &&
    world.capabilities.hookForceClaim === true &&
    world.capabilities.hookRetention?.active === true &&
    world.capabilities.resolvedHookResume === true
  );
}

export function isPortalEligiblePayload(payload: unknown): payload is Record<string, unknown> {
  if (
    !isObject(payload) ||
    payload.kind !== "send" ||
    payload.caller !== undefined ||
    payload.reply === true ||
    payload.handoffPortal !== undefined
  ) {
    return false;
  }
  const inner = payload.payload;
  if (isObject(inner) && Array.isArray(inner.answers) && inner.answers.length > 0) {
    return false;
  }
  return true;
}

export function canPrebootHandoffPortal(
  world: Pick<World, "capabilities">,
  holder: Pick<Hook, "resumeContext">,
  payload: unknown,
  currentDeploymentId: string | undefined,
): boolean {
  if (!isPortalCapableWorld(world)) return false;
  if (!isPortalEligiblePayload(payload)) return false;
  if (
    currentDeploymentId === undefined ||
    currentDeploymentId.length === 0 ||
    currentDeploymentId === "latest"
  ) {
    return false;
  }
  const ownerDeploymentId = holder.resumeContext?.deploymentId;
  if (ownerDeploymentId === undefined || ownerDeploymentId === currentDeploymentId) return false;
  return readCachedPortalCapability(ownerDeploymentId) !== false;
}

function probeDeploymentPortalCapability(
  world: Pick<World, "runs">,
  oldDeploymentId: string,
  runId: string,
): void {
  if (
    readCachedPortalCapability(oldDeploymentId) !== undefined ||
    pendingPortalCapabilityProbes.has(oldDeploymentId) ||
    typeof world.runs?.get !== "function"
  ) {
    return;
  }
  const probe = world.runs
    .get(runId, { resolveData: "none" })
    .then((run) => {
      if (run.attributes?.[EVE_HANDOFF_PORTAL_ATTRIBUTE] === "1") {
        writeCachedPortalCapability(oldDeploymentId, { capable: true });
        return;
      }
      const hasSessionAttr =
        typeof run.attributes?.[EVE_SESSION_ATTRIBUTE] === "string" &&
        run.attributes[EVE_SESSION_ATTRIBUTE].length > 0;
      const isInitialSessionRun = run.attributes?.[EVE_TYPE_ATTRIBUTE] === "session";
      if (hasSessionAttr || isInitialSessionRun) {
        writeCachedPortalCapability(oldDeploymentId, {
          capable: false,
          expiresAt: Date.now() + PORTAL_CAPABLE_FALSE_TTL_MS,
        });
      }
    })
    .catch(() => {})
    .finally(() => {
      pendingPortalCapabilityProbes.delete(oldDeploymentId);
    });
  pendingPortalCapabilityProbes.set(oldDeploymentId, probe);
}

function buildPortalDescriptor(
  seed: CapturedRunSeed,
  input: {
    readonly currentDeploymentId: string;
    readonly holder: Pick<Hook, "environment" | "ownerId" | "projectId">;
    readonly portalToken: string;
    readonly retention?: AgentWorkflowRetentionDefinition;
  },
): HandoffPortalDescriptor {
  const { currentDeploymentId, holder, portalToken, retention } = input;
  const executionContext = seed.eventData?.executionContext;
  const workflowCoreVersion =
    typeof executionContext?.workflowCoreVersion === "string"
      ? executionContext.workflowCoreVersion
      : undefined;
  const nodeVersion =
    typeof executionContext?.nodeVersion === "string" ? executionContext.nodeVersion : undefined;
  const hookResumeInputVersion =
    typeof executionContext?.hookResumeInputVersion === "number"
      ? executionContext.hookResumeInputVersion
      : undefined;
  const encryptionPublicKey = seed.eventData?.encryptionPublicKey;
  const specVersion = seed.specVersion;
  const hook: HandoffPortalHookHandle = {
    createdAt: seed.createdAt,
    environment: holder.environment,
    hookId: seed.eventData?.startHook?.hookId ?? startHookId(seed.runId),
    isWebhook: false,
    ownerId: holder.ownerId,
    projectId: holder.projectId,
    resumeContext: {
      deploymentId: seed.eventData?.deploymentId ?? currentDeploymentId,
      workflowName: seed.eventData?.workflowName ?? workflowEntryReference.workflowId,
      ...(specVersion !== undefined && { runSpecVersion: specVersion }),
      ...(workflowCoreVersion !== undefined && { workflowCoreVersion }),
      ...(nodeVersion !== undefined && { nodeVersion }),
      ...(encryptionPublicKey !== undefined && { encryptionPublicKey }),
      ...(hookResumeInputVersion !== undefined && { hookResumeInputVersion }),
    },
    runId: seed.runId,
    ...(specVersion !== undefined && { specVersion }),
    token: portalToken,
  };
  return retention === undefined ? { hook } : { hook, retention };
}

export async function prepareHandoffPortal(input: {
  readonly currentDeploymentId: string;
  readonly holder: Pick<Hook, "environment" | "ownerId" | "projectId" | "resumeContext" | "runId">;
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly sessionId?: string;
  readonly workflowVm?: AgentWorkflowVmDefinition;
  readonly world: World;
}): Promise<PreparedHandoffPortal | undefined> {
  const { currentDeploymentId, holder, retention, sessionId, workflowVm, world } = input;
  const oldDeploymentId = holder.resumeContext?.deploymentId;
  const knownCapable =
    oldDeploymentId === undefined ? undefined : readCachedPortalCapability(oldDeploymentId);
  if (knownCapable === false) return undefined;
  if (knownCapable === undefined && oldDeploymentId !== undefined) {
    probeDeploymentPortalCapability(world, oldDeploymentId, holder.runId);
  }
  const portalToken = `eve:handoff:portal:${crypto.randomUUID()}`;
  const portalInput: HandoffPortalWorkflowEntryInput = {
    kind: "handoff-portal",
    ownerDeploymentId: currentDeploymentId,
    portalToken,
    ...(retention !== undefined && { retention }),
    ...(sessionId !== undefined && { sessionId }),
  };
  const ready = Promise.withResolvers<HandoffPortalDescriptor | undefined>();
  let resolved = false;
  const resolveReady = (descriptor: HandoffPortalDescriptor | undefined): void => {
    if (resolved) return;
    resolved = true;
    ready.resolve(descriptor);
  };
  const capture = captureCreatedRun(world, (seed) => {
    resolveReady(
      buildPortalDescriptor(seed, {
        currentDeploymentId,
        holder,
        portalToken,
        retention,
      }),
    );
  });
  const startOptions: StartOptionsWithoutDeploymentId = {
    allowReservedAttributes: true,
    attributes: {
      [EVE_DIRECT_REPLY_ATTRIBUTE]: "1",
      [EVE_HANDOFF_PORTAL_ATTRIBUTE]: "1",
      [EVE_PREWARM_ATTRIBUTE]: "1",
      [EVE_VERSION_ATTRIBUTE]: installedEveVersion(),
      ...(sessionId !== undefined && { [EVE_SESSION_ATTRIBUTE]: sessionId }),
    },
    hook: { token: portalToken },
    ...(retention !== undefined && { experimental_retention: retention }),
  };
  const runtime = resolveWorkflowVmForStart(workflowVm);
  if (runtime !== undefined) startOptions.runtime = runtime;
  const settled = withWorkflowStartContext(async () => {
    try {
      const started = await start(workflowEntryReference, [portalInput], {
        ...startOptions,
        deploymentId: currentDeploymentId,
        world: capture.world,
      });
      if (!resolved) {
        await started.cancel?.().catch(() => {});
        resolveReady(undefined);
      }
    } catch (error) {
      log.debug("failed to pre-boot handoff portal", {
        currentDeploymentId,
        error: formatError(error),
        ...(sessionId !== undefined && { sessionId }),
      });
      resolveReady(undefined);
    }
  });
  const portal = await ready.promise;
  if (portal === undefined) {
    await settled;
    return undefined;
  }
  return { portal, settled };
}

export async function abortOrCancelPortal(
  world: World,
  portal: HandoffPortalHookHandle,
): Promise<void> {
  try {
    await resumeHook(portal, { kind: "abort" } satisfies HandoffPortalMessage);
    return;
  } catch (error) {
    if (HookNotFoundError.is(error) || isRunInactive(error)) return;
  }
  try {
    await cancelRun(world, portal.runId, { cancelReason: "Handoff portal aborted" });
  } catch (error) {
    if (!isRunInactive(error)) throw error;
  }
}
