export type {
  AuthorizationCallback,
  AuthorizationDefinition,
  ConnectionAuthDefinition,
  ConnectionCallbackContext,
  ConnectionAuthResolver,
  ConnectionPrincipal,
  HeadersDefinition,
  InteractiveAuthorizationDefinition,
  NonInteractiveAuthorizationDefinition,
  TokenResult,
  ToolFilterDefinition,
} from "#shared/connection-types.js";
export { defineInteractiveAuthorization } from "#shared/connection-types.js";
export {
  defineDynamic,
  type DynamicConnectionDefinition,
  type DynamicConnectionResult,
  type DynamicConnectionSet,
} from "#public/definitions/connections/dynamic.js";
export type {
  DynamicContext,
  DynamicKey,
  DynamicModelContext,
  DynamicSentinel,
  DynamicTurn,
  Memo,
  Occurrence,
  SessionFrame,
} from "#dynamic/definition.js";
export type {
  ConnectionEvent,
  ConnectionEventMethod,
  InboundConnectionEvent,
  StaticConnectionEventContext,
  StaticConnectionEvents,
  VerifyConnectionEventContext,
  VerifyConnectionEventResult,
} from "#public/definitions/connections/events.js";
export {
  defineMcpClientConnection,
  type McpClientConnectionDefinition,
} from "#public/definitions/connections/mcp.js";
export type {
  ConnectionToolCallDefinition,
  ProvidedArgumentContext,
  ProvidedArgumentsDefinition,
  ProvidedArgumentValue,
} from "#public/definitions/connections/tool-call.js";
export {
  defineOpenAPIConnection,
  type OpenAPIConnectionDefinition,
  type OpenAPISpecSource,
} from "#public/definitions/connections/openapi.js";
export {
  defineWebhookConnection,
  type WebhookConnectionDefinition,
} from "#public/definitions/connections/webhook.js";
export {
  type ConnectionAuthorizationChallenge,
  ConnectionAuthorizationFailedError,
  type ConnectionAuthorizationFailedErrorOptions,
  ConnectionAuthorizationRequiredError,
  type ConnectionAuthorizationRequiredErrorOptions,
  isConnectionAuthorizationFailedError,
  isConnectionAuthorizationRequiredError,
} from "#public/connections/errors.js";
