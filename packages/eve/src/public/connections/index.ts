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
} from "#definitions/authoring/connections/dynamic.js";
export type {
  DynamicContext,
  DynamicKey,
  DynamicLifetime,
  DynamicModelContext,
  DynamicOptions,
  DynamicSentinel,
  DynamicTurn,
  Memo,
  Occurrence,
  SessionFrame,
} from "#dynamic/definition.js";
export {
  defineMcpClientConnection,
  type McpClientConnectionDefinition,
} from "#definitions/authoring/connections/mcp.js";
export type {
  ConnectionToolCallDefinition,
  ProvidedArgumentContext,
  ProvidedArgumentsDefinition,
  ProvidedArgumentValue,
} from "#definitions/authoring/connections/tool-call.js";
export {
  defineOpenAPIConnection,
  type OpenAPIConnectionDefinition,
  type OpenAPISpecSource,
} from "#definitions/authoring/connections/openapi.js";
export {
  type ConnectionAuthorizationChallenge,
  ConnectionAuthorizationFailedError,
  type ConnectionAuthorizationFailedErrorOptions,
  ConnectionAuthorizationRequiredError,
  type ConnectionAuthorizationRequiredErrorOptions,
  isConnectionAuthorizationFailedError,
  isConnectionAuthorizationRequiredError,
} from "#public/connections/errors.js";
