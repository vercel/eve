import type { HeadersValue } from "#client/types.js";
import { type OutboundAuthFn, vercelOidc } from "#shared/outbound-auth.js";
import {
  defineRemoteAgent,
  type RemoteAgentDefinition,
  type RemoteAgentUrl,
} from "#definitions/authoring/remote-agent.js";
import { isVercelRuntimeEnvironment } from "#shared/vercel-environment.js";
import { normalizePublicRoutePrefix } from "#shared/public-route-prefix.js";
import type { AgentToolExposure } from "#shared/agent-definition.js";

const WORKSPACE_AGENT_NAME = Symbol.for("eve.workspace-agent.name");

type BrandedWorkspaceSubagent = RemoteAgentDefinition & {
  readonly [WORKSPACE_AGENT_NAME]: string;
};

/** Runtime transport for one workspace peer. */
export interface WorkspaceAgentTransport {
  readonly auth?: OutboundAuthFn;
  readonly headers?: HeadersValue;
  readonly url: RemoteAgentUrl;
}

/** A workspace peer exposed as one remote subagent. */
export interface WorkspaceAgentDefinition {
  /** Overrides the peer agent's description in the parent's tool definition. */
  readonly description?: string;
  readonly forwardPrincipal?: boolean;
  /** Name of the peer workspace member, such as `research`. */
  readonly name: string;
  /**
   * How eve exposes this workspace peer to the parent model: `true` lists it
   * as a tool, `"deferred"` makes it a catalog entry the model finds with
   * `eve__search` and calls with `eve__tool`, and `false` keeps it callable only from
   * workflow tools. Defaults to `true`.
   */
  readonly tool?: AgentToolExposure;
  /** Overrides environment-aware workspace routing and service authentication. */
  readonly transport?: WorkspaceAgentTransport;
}

/** Defines one workspace peer as a remote subagent. */
export function defineWorkspaceAgent(definition: WorkspaceAgentDefinition): RemoteAgentDefinition {
  const transport = definition.transport ?? defaultWorkspaceAgentTransport(definition.name);
  const remote = defineRemoteAgent({
    auth: transport.auth,
    description: definition.description ?? "",
    forwardPrincipal: definition.forwardPrincipal,
    headers: transport.headers,
    tool: definition.tool,
    url: transport.url,
  }) as BrandedWorkspaceSubagent;
  Object.defineProperty(remote, WORKSPACE_AGENT_NAME, { value: definition.name });
  return remote;
}

export function workspaceSubagentName(value: unknown): string | undefined {
  return isBrandedWorkspaceSubagent(value) ? value[WORKSPACE_AGENT_NAME] : undefined;
}

function isBrandedWorkspaceSubagent(value: unknown): value is BrandedWorkspaceSubagent {
  return typeof value === "object" && value !== null && Reflect.has(value, WORKSPACE_AGENT_NAME);
}

function workspaceAgentRoutePrefix(name: string): string {
  const callerRoutePrefix = normalizePublicRoutePrefix(process.env.EVE_PUBLIC_ROUTE_PREFIX);
  const namespace =
    callerRoutePrefix?.slice(0, callerRoutePrefix.lastIndexOf("/")) ??
    (process.env.VERCEL_ENV === "development" ? "" : "/eve");
  return `${namespace}/${name}`;
}

function defaultWorkspaceAgentTransport(name: string): WorkspaceAgentTransport {
  const auth = vercelOidc();
  return {
    auth: async () => {
      requireVercelWorkspaceEnvironment();
      return process.env.VERCEL_ENV === "development" ? { headers: {} } : auth();
    },
    url: () => {
      requireVercelWorkspaceEnvironment();
      const development = process.env.VERCEL_ENV === "development";
      const host =
        process.env.VERCEL_ENV === "production"
          ? process.env.VERCEL_PROJECT_PRODUCTION_URL
          : process.env.VERCEL_URL;
      if (host === undefined || host.length === 0) {
        throw new Error(
          "The default workspace-agent transport requires VERCEL_URL, or VERCEL_PROJECT_PRODUCTION_URL in production.",
        );
      }
      return `${development ? "http" : "https"}://${host}${workspaceAgentRoutePrefix(name)}`;
    },
  };
}

function requireVercelWorkspaceEnvironment(): void {
  if (isVercelRuntimeEnvironment()) return;
  throw new Error(
    "No default workspace-agent transport is available in this environment. Provide transport to defineWorkspaceAgent().",
  );
}
