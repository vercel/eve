import type { Approval } from "#approval/definition.js";
import type { ConnectionEvents } from "#shared/connection-event-types.js";
import type { ConnectionEventsBackend } from "#shared/connection-events.js";
import type {
  AuthorizationDefinition,
  ConnectionAuthResolver,
  ConnectionProtocol,
  ConnectionToolCallDefinition,
  HeadersDefinition,
  OpenAPISpecSource,
  ToolFilterDefinition,
} from "#shared/connection-types.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import type { VercelConnectMetadata } from "#shared/vercel-connect-metadata.js";

export interface CoreConnectionDescriptor {
  readonly connectionName: string;
  readonly description: string;
}

export interface ResolvedConnectionEvents {
  readonly callbacks: ConnectionEvents;
  readonly authorization: Readonly<AuthorizationDefinition>;
  readonly connector: string;
  readonly backend: ConnectionEventsBackend;
}

export interface ResolvedConnectionDefinition
  extends CoreConnectionDescriptor, Readonly<ModuleSourceRef> {
  readonly experimental_events?: ResolvedConnectionEvents;
  readonly protocolVersionDiscovery?: boolean;
  readonly forwardPrincipal?: boolean;
  readonly credentialBoundSessions?: boolean;
  readonly listingTimeoutMs?: number;
  readonly skills?: boolean;
  readonly approval?: Approval;
  readonly authorization?: Readonly<AuthorizationDefinition> | ConnectionAuthResolver;
  readonly headers?: Readonly<HeadersDefinition>;
  readonly instanceId?: string;
  readonly toolCall?: Readonly<ConnectionToolCallDefinition>;
  readonly protocol: ConnectionProtocol;
  readonly spec?: OpenAPISpecSource;
  readonly tools?: Readonly<ToolFilterDefinition>;
  readonly url: string;
  readonly vercelConnect?: VercelConnectMetadata;
}
