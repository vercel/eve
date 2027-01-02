import {
  ensureSandboxAccess,
  sandboxIdleTimeoutMs,
  type EnsuredSandboxAccess,
} from "#sandbox/ensure.js";
import { sandboxConnectionPool } from "#sandbox/runtime/connection-pool.js";
import type { HarnessSessionBase } from "#harness/types.js";
import type { SandboxAccess, SandboxState } from "#sandbox/state.js";
import type { ContextContainer } from "#context/container.js";
import {
  AgentSessionRuntimeOverridesKey,
  SandboxKey,
  SandboxTerminalCleanupKey,
  SessionIdKey,
  SessionKey,
  type SessionAuth,
  type SessionAuthContext,
} from "#context/keys.js";
import type { AgentSessionRuntimeOverrides } from "#shared/agent-definition.js";
import type { JsonObject } from "#shared/json.js";
import { ChannelKey, SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import {
  runtimeNodeId,
  type AgentSandbox,
  type SessionAgent,
} from "#execution/session/session-agent.js";
import type { FrameworkContextProvider } from "#execution/session/step-scope/provider.js";
import type { SessionPrewarmer } from "#execution/session/step-scope/prewarm.js";
import { createLogger, logError } from "#context/logging.js";

const log = createLogger("context.sandbox");

export const sandboxPrewarmer: SessionPrewarmer = {
  name: "sandbox",
  start(ctx, phase) {
    if (phase !== "session") return;
    const access = ctx.get(SandboxKey) as EnsuredSandboxAccess | undefined;
    if (access?.idleTimeoutMs === 0) return;
    access?.prepare();
  },
};

export type StepSandboxSource = {
  readonly nodeId?: string;
  readonly sandbox: () => Promise<AgentSandbox | undefined>;
};

async function selectSessionSandbox(input: {
  readonly agent: StepSandboxSource | undefined;
  readonly channelState: unknown;
  readonly runtimeOverrides?: AgentSessionRuntimeOverrides;
  readonly sessionId: string;
}) {
  const sandbox = await input.agent?.sandbox();
  if (input.agent === undefined || sandbox === undefined) return undefined;
  const adapterState = input.channelState as Record<string, unknown> | undefined;
  const sharedSandbox = input.runtimeOverrides?.sharedSandbox;
  const parentSandboxState =
    (adapterState?.parentSandboxState as SandboxState | undefined) ?? sharedSandbox?.sandboxState;
  const inheritsParent = sandbox.registry.sandbox?.definition.kind === "parent";
  const ownerSandboxSessionId =
    (adapterState?.sandboxSessionId as string | undefined) ?? sharedSandbox?.ownerSessionId;
  const sandboxMode = input.runtimeOverrides?.sandbox;
  const hasOwnerBinding = ownerSandboxSessionId !== undefined || parentSandboxState !== undefined;
  const reusesOwnerSandbox =
    sandboxMode === "isolated"
      ? false
      : sandboxMode === "shared"
        ? hasOwnerBinding
        : inheritsParent || ownerSandboxSessionId !== undefined;
  const childMetadata =
    (adapterState?.childSandboxMetadata as JsonObject | undefined) ??
    input.runtimeOverrides?.childMetadata;
  return {
    agent: input.agent,
    ...(childMetadata !== undefined && { childMetadata }),
    ownsSandbox: !reusesOwnerSandbox,
    parentSandboxState: reusesOwnerSandbox ? parentSandboxState : undefined,
    sandbox,
    sandboxSessionId: reusesOwnerSandbox
      ? (ownerSandboxSessionId ?? input.sessionId)
      : input.sessionId,
  };
}

export async function sessionSandboxIdleTimeoutMs(input: {
  readonly agent: SessionAgent | undefined;
  readonly channelState: unknown;
  readonly runtimeOverrides?: AgentSessionRuntimeOverrides;
  readonly sandboxState: SandboxState | undefined;
  readonly sessionId: string;
}): Promise<number | undefined> {
  const selected = await selectSessionSandbox(input);
  if (selected === undefined || !selected.ownsSandbox) return undefined;
  return sandboxIdleTimeoutMs(
    selected.sandbox.registry,
    selected.sandboxSessionId,
    input.sandboxState?.session,
  );
}

export async function createStepSandboxAccess(
  ctx: ContextContainer,
  session: HarnessSessionBase,
  source: StepSandboxSource | undefined,
): Promise<
  | {
      readonly nodeId: string;
      readonly ownsSandbox: boolean;
      readonly sandbox: AgentSandbox;
      readonly value: EnsuredSandboxAccess;
    }
  | undefined
> {
  const selected = await selectSessionSandbox({
    agent: source,
    channelState: ctx.get(ChannelKey)?.state,
    runtimeOverrides: ctx.get(AgentSessionRuntimeOverridesKey),
    sessionId: ctx.require(SessionIdKey),
  });
  if (selected === undefined) return undefined;
  const { agent, sandbox } = selected;
  const nodeId = runtimeNodeId(agent);

  const sessionContext = ctx.get(SessionKey);
  const pool =
    sessionContext === undefined
      ? undefined
      : {
          authScope: sandboxAuthScope(sessionContext.auth),
          pool: sandboxConnectionPool,
        };

  const access = await ensureSandboxAccess({
    ...sandbox.template,
    ...(selected.childMetadata !== undefined && { childMetadata: selected.childMetadata }),
    nodeId,
    ownsSandbox: selected.ownsSandbox,
    ...(pool !== undefined && { pool }),
    registry: sandbox.registry,
    sessionId: selected.sandboxSessionId,
    state: session.sandboxState ?? selected.parentSandboxState ?? null,
  });
  ctx.setVirtualContext(SandboxTerminalCleanupKey, (reason) => access.end(reason));
  return { nodeId, ownsSandbox: selected.ownsSandbox, sandbox, value: access };
}

export const sandboxProvider: FrameworkContextProvider<SandboxAccess> = {
  key: SandboxKey,

  create(ctx: ContextContainer, session: HarnessSessionBase) {
    return createStepSandboxAccess(ctx, session, ctx.get(SessionAgentKey));
  },

  async commit(access, session) {
    const ensured = access as EnsuredSandboxAccess;
    await ensured.settle();
    if (ensured.wasTouched?.() === false) return session;
    return {
      ...session,
      sandboxState: await access.captureState(),
    };
  },

  rollback(access) {
    (access as EnsuredSandboxAccess).markUnhealthy?.();
  },

  async dispose(access) {
    await (access as EnsuredSandboxAccess).release().catch((error: unknown) => {
      logError(log, "failed to close a step's sandbox connection", error);
    });
  },
};

function principalIdentity(auth: SessionAuthContext | null) {
  if (auth === null) return null;
  return [
    auth.principalType,
    auth.issuer ?? auth.authenticator,
    auth.principalId,
    auth.subject ?? null,
  ];
}

function sandboxAuthScope(auth: SessionAuth): string {
  return JSON.stringify([
    principalIdentity(auth.current),
    principalIdentity(auth.initiator),
    ...(auth.steeredBy ?? []).map(principalIdentity),
  ]);
}
