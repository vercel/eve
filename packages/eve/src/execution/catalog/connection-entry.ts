import type { StandardSchemaV1 } from "#shared/standard-schema.js";
import {
  resolveApprovalPolicy,
  type Approval,
  type ApprovalContext,
  type ApprovalPolicy,
  type ApprovalResponseContext,
  type ApprovalResponseDecision,
  type ApprovalResponsePolicy,
  type ApprovalStatus,
  type ConnectionToolAnnotations,
} from "#approval/definition.js";
import { withAgentApproval } from "#approval/agent.js";
import {
  isConnectionAuthorizationFailedError,
  isConnectionAuthorizationRequiredError,
} from "#connections/errors.js";
import { connectionToolName } from "#shared/connection-ownership.js";
import { parseConnectionApprovalPins } from "#context/codecs.js";
import { ContextKey, type ContextAccessor, type ContextReader } from "#context/key.js";
import { isApprovalRecheck, inheritApprovalContext } from "#approval/evaluation.js";
import { approvalDecision } from "#approval/status.js";
import { isAuthorizationSignal, type AuthorizationSignal } from "#harness/authorization.js";
import { hasPendingAuthorizationResult } from "#execution/hitl/authorization-attempts.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { approvalContextOf } from "#harness/tools.js";
import {
  createConnectionApproval,
  withConnectionApprovalScope,
} from "#connections/runtime/approval-scope.js";
import { withModelCall } from "#connections/runtime/identity-hold.js";
import { isTurnSteered } from "#context/turn-authority.js";
import type { AlsContext } from "#context/container.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import {
  connectionToolModelOutput,
  toConnectionToolResult,
} from "#connections/runtime/tool-result.js";
import type { ResolvedConnectionDefinition } from "#compiler/types.js";
import type { ConnectionClient, ConnectionToolMetadata } from "#shared/connection-types.js";
import { displayProperName, displayTitle } from "#protocol/session-projection/display-name.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import type { ToolExecuteOptions } from "#tools/definition.js";
import { refineJsonSchema } from "#tools/schema-combinators.js";
import { defineJsonSchema } from "#tools/schema.js";
import { SEARCH_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";

import {
  authorizationRequired,
  completeConnectionSignIn,
  listConnectionTools,
  listConnectionSkills,
  listingFailureMessage,
  listToolMetadata,
} from "./connection-auth.js";
import { closestNames } from "./rank.js";
import { connectionToolSignature } from "./signatures.js";

const MAX_APPROVAL_PINS = 50;

const CONNECTION_CHANGED_MESSAGE =
  "The connection for this tool call changed or is unavailable. Request a new tool call and approval.";

const ConnectionApprovalPinsKey = new ContextKey<Readonly<Record<string, string>>>(
  "eve.connectionApprovalPins",
  {
    codec: {
      deserialize: (data) => parseConnectionApprovalPins(data, MAX_APPROVAL_PINS),
      serialize: (value) => value,
    },
    persistence: "durable",
  },
);

function instanceKey(connection: ResolvedConnectionDefinition): string {
  return connection.instanceId ?? "";
}

const CHANGED_INSTANCE = "\u0000changed";

export async function connectionToolOutputSchema(
  registry: ConnectionRegistry,
  connections: readonly ResolvedConnectionDefinition[],
  fullToolName: string,
): Promise<
  { readonly protocol: "mcp" | "openapi"; readonly schema: Record<string, unknown> } | undefined
> {
  for (const connection of connections) {
    const prefix = connectionToolName(connection.connectionName, "");
    if (fullToolName.length <= prefix.length || !fullToolName.startsWith(prefix)) continue;
    const bareName = fullToolName.slice(prefix.length);
    const client = registry.getClient(connection.connectionName);
    let tools: readonly ConnectionToolMetadata[];
    try {
      tools = await listToolMetadata(connection, client);
    } catch {
      return undefined;
    }
    const found = tools.find((entry) => entry.name === bareName);
    return found?.outputSchema === undefined
      ? undefined
      : { protocol: connection.protocol, schema: found.outputSchema };
  }
  return undefined;
}

export function composeConnectionApproval(input: {
  readonly agentApproval?: Approval;
  readonly annotations: () => Promise<ConnectionToolAnnotations | undefined>;
  readonly connection: ResolvedConnectionDefinition;
}): Approval | undefined {
  return connectionApproval(
    input.connection,
    withAgentApproval(input.agentApproval, input.connection.approval),
    input.annotations,
  );
}

export function connectionEntry(
  registry: ConnectionRegistry,
  connection: ResolvedConnectionDefinition,
  toolName: string,
  agentApproval?: Approval,
  excluded?: ReadonlySet<string>,
): HarnessToolDefinition {
  const label = `${displayProperName(connection.connectionName)}: ${displayTitle(toolName)}`;
  const annotations = () => toolAnnotations(registry, connection, toolName);
  const approval = composeConnectionApproval({ agentApproval, annotations, connection });
  return {
    approval,
    ...(agentApproval === undefined && {
      composeAgentApproval: (agent: Approval) => {
        const composed = composeConnectionApproval({
          agentApproval: agent,
          annotations,
          connection,
        });
        return {
          approval: composed,
          execute: (input: unknown, options: ToolExecuteOptions) =>
            callConnectionTool(
              registry,
              connection,
              toolName,
              input,
              options,
              composed !== undefined,
            ),
        };
      },
    }),
    deferred: true,
    description: "",
    execute: (input: unknown, options: ToolExecuteOptions) =>
      callConnectionTool(registry, connection, toolName, input, options, approval !== undefined),
    inputSchema: refineJsonSchema({}, (input) =>
      checkInput(registry, connection, toolName, input, excluded),
    ),
    label: { start: () => label },
    name: connectionToolName(connection.connectionName, toolName),
    prewarm: (options) => prewarmConnection(registry, connection, options.ctx),
    prewarmKey: `connection:${connection.connectionName}`,
    toModelOutput: connectionModelOutput(connection),
  };
}

async function prewarmConnection(
  registry: ConnectionRegistry,
  connection: ResolvedConnectionDefinition,
  ctx: AlsContext | undefined,
): Promise<void> {
  if (isTurnSteered(ctx)) return;
  if (hasPendingAuthorizationResult(connection.connectionName, connection.instanceId, ctx)) return;
  await withModelCall(() =>
    listToolMetadata(connection, registry.getClient(connection.connectionName)),
  );
}

function connectionModelOutput(
  connection: ResolvedConnectionDefinition,
): NonNullable<HarnessToolDefinition["toModelOutput"]> {
  const custom = connection.toolCall?.toModelOutput;
  if (custom === undefined) return connectionToolModelOutput;
  return (output, ctx) => custom(output, { ...ctx, defaultModelOutput: connectionToolModelOutput });
}

export function connectionEventActionApproval(
  connection: ResolvedConnectionDefinition,
  agentApproval?: Approval,
): Approval | undefined {
  return composeConnectionApproval({
    agentApproval,
    annotations: async () => undefined,
    connection,
  });
}

export async function runConnectionEventAction(
  registry: ConnectionRegistry,
  connection: ResolvedConnectionDefinition,
  action: string,
  input: unknown,
  options: ToolExecuteOptions,
  agentApproval?: Approval,
): Promise<unknown> {
  releaseApprovalPin(options.toolCallId, connection, options.ctx);
  const session = await completeConnectionSignIn(registry, connection, options.ctx);
  const actions = session.client.eventActions;
  if (actions === undefined) throw new Error("Unknown subscription for this caller.");
  const approval = createConnectionApproval(connection.connectionName, options.approval?.responder);
  try {
    return await withConnectionApprovalScope(approval, () =>
      actions.execute(action, input, {
        abortSignal: options.abortSignal,
        ...(approval !== undefined && { approval }),
        callId: options.toolCallId,
      }),
    );
  } catch (error) {
    if (!isConnectionAuthorizationRequiredError(error)) throw error;
    const required = authorizationRequired(connection.connectionName, session, error);
    if ("failure" in required) throw new Error(required.failure);
    const signal = await session.auth.handleError(required.error, required.authorization);
    if (
      (connection.approval !== undefined || agentApproval !== undefined) &&
      isAuthorizationSignal(signal)
    )
      pinApprovedInstance(options.toolCallId, connection, options.ctx);
    return signal;
  }
}

export function connectionSignInEntry(
  registry: ConnectionRegistry,
  connection: ResolvedConnectionDefinition,
): HarnessToolDefinition {
  const displayName = displayProperName(connection.connectionName);
  const signIn = connection.skills
    ? `Sign in to ${displayName}`
    : `Sign in to use the ${displayName} tools`;
  return {
    composeAgentApproval: () => ({}),
    deferred: true,
    description:
      connection.description === "" ? `${signIn}.` : `${signIn}: ${connection.description}`,
    execute: (_input, options) => connect(registry, connection, options),
    inputSchema: defineJsonSchema({ type: "object", properties: {}, additionalProperties: false }),
    label: { start: () => `Sign in to ${displayName}` },
    name: connection.connectionName,
  };
}

async function connect(
  registry: ConnectionRegistry,
  connection: ResolvedConnectionDefinition,
  options: ToolExecuteOptions,
): Promise<string | AuthorizationSignal> {
  const session = await completeConnectionSignIn(registry, connection, options.ctx);
  const listing = await listConnectionTools(connection, session, { refresh: true });
  if ("authorization" in listing) {
    return await session.auth.handleError(listing.error, listing.authorization);
  }
  const includeSkills = connection.skills && options.toolDirectory?.has(SKILL_TOOL_NAME);
  const skills = includeSkills ? await listConnectionSkills(connection, session) : { skills: [] };
  if ("authorization" in skills)
    return await session.auth.handleError(skills.error, skills.authorization);
  if ("failure" in listing && !("skills" in skills && skills.skills.length > 0)) {
    throw new Error(listing.failure);
  }
  if ("failure" in skills && !("tools" in listing && listing.tools.length > 0)) {
    if (isConnectionAuthorizationFailedError(skills.error)) throw skills.error;
    throw new Error(skills.failure);
  }
  const displayName = displayProperName(connection.connectionName);
  const search = `${SEARCH_TOOL_NAME}({ query: "${connection.connectionName}__" })`;
  const signedIn = session.scoped !== undefined && session.auth.isJustAuthorized(session.scoped);
  if (includeSkills)
    return `${signedIn ? `Signed in to ${displayName}` : `${displayName} is available`}. Search with ${search}.`;
  return signedIn
    ? `Signed in to ${displayName}. Find the ${displayName} tools with ${search}.`
    : `The ${displayName} tools are available. Find them with ${search}.`;
}

async function callConnectionTool(
  registry: ConnectionRegistry,
  connection: ResolvedConnectionDefinition,
  toolName: string,
  rawInput: unknown,
  options: ToolExecuteOptions,
  gated: boolean,
): Promise<unknown> {
  releaseApprovalPin(options.toolCallId, connection, options.ctx);
  const result = await runConnectionTool(registry, connection, toolName, rawInput, options);
  if (gated && isAuthorizationSignal(result)) {
    pinApprovedInstance(options.toolCallId, connection, options.ctx);
  }
  return result;
}

async function runConnectionTool(
  registry: ConnectionRegistry,
  connection: ResolvedConnectionDefinition,
  toolName: string,
  rawInput: unknown,
  options: ToolExecuteOptions,
): Promise<unknown> {
  const session = await completeConnectionSignIn(registry, connection, options.ctx);
  const { auth, client, scoped } = session;
  const modelInput = withoutProvidedArguments(connection, rawInput);
  let checked!: Extract<CallCheck, { readonly tool: ConnectionToolMetadata }>;
  for (let attempt = 0; ; attempt += 1) {
    const listing = await listConnectionTools(connection, session, {
      refresh: attempt > 0 && client.toolMetadataFromCache === true,
    });
    const fromCache = client.toolMetadataFromCache === true;
    if ("failure" in listing) {
      if (isConnectionAuthorizationFailedError(listing.error)) throw listing.error;
      throw new Error(listing.failure);
    }
    if ("authorization" in listing) {
      return await auth.handleError(listing.error, listing.authorization);
    }
    const candidate = await checkCall(
      connection,
      listing.tools,
      toolName,
      modelInput,
      options.excludedTools,
    );
    if (!("issues" in candidate)) {
      checked = candidate;
      break;
    }
    if (attempt > 0 || !fromCache) {
      throw new Error(issuesMessage(candidate.issues));
    }
  }
  const { input, tool } = checked;

  let raw: unknown;
  const approval = createConnectionApproval(connection.connectionName, options.approval?.responder);
  try {
    raw = await executeWithDeadline(
      connection.connectionName,
      client,
      tool.name,
      input,
      options,
      approval,
    );
  } catch (error) {
    if (isConnectionAuthorizationRequiredError(error)) return await auth.handleError(error, scoped);
    throw error;
  }

  const result = toConnectionToolResult(connection.protocol, tool, raw);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

const CALL_TIMEOUT_MS = 5 * 60_000;

async function executeWithDeadline(
  connectionName: string,
  client: ConnectionClient,
  toolName: string,
  input: unknown,
  options: ToolExecuteOptions,
  approval?: ReturnType<typeof createConnectionApproval>,
): Promise<unknown> {
  const turn = options.abortSignal;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), CALL_TIMEOUT_MS);
  try {
    return await client.executeTool(toolName, input, {
      abortSignal: turn === undefined ? deadline.signal : AbortSignal.any([turn, deadline.signal]),
      ...(approval !== undefined && { approval }),
      callId: options.toolCallId,
      ...(options.onProgress !== undefined && { onProgress: options.onProgress }),
    });
  } catch (error) {
    if (!deadline.signal.aborted || turn?.aborted === true) throw error;
    throw new Error(
      `"${connectionName}" did not answer ${toolName} within ${CALL_TIMEOUT_MS / 60_000} minutes. It may still have run, so check before you retry.`,
      { cause: error },
    );
  } finally {
    clearTimeout(timer);
  }
}

async function checkInput(
  registry: ConnectionRegistry,
  connection: ResolvedConnectionDefinition,
  toolName: string,
  input: unknown,
  excluded?: ReadonlySet<string>,
): Promise<StandardSchemaV1.Result<unknown>> {
  const client = registry.getClient(connection.connectionName);
  const modelInput = withoutProvidedArguments(connection, input);
  for (let attempt = 0; ; attempt += 1) {
    let tools: readonly ConnectionToolMetadata[];
    try {
      tools = await listToolMetadata(connection, client, {
        refresh: attempt > 0 && client.toolMetadataFromCache === true,
      });
    } catch (error) {
      if (isConnectionAuthorizationRequiredError(error)) return { value: input };
      return { issues: [{ message: listingFailureMessage(connection.connectionName, error) }] };
    }
    const fromCache = client.toolMetadataFromCache === true;
    const checked = await checkCall(connection, tools, toolName, modelInput, excluded);
    if (!("issues" in checked)) return { value: modelInput };
    if (attempt > 0 || !fromCache) return { issues: checked.issues };
  }
}

type CallCheck =
  | { readonly input: JsonObject; readonly tool: ConnectionToolMetadata }
  | { readonly issues: readonly StandardSchemaV1.Issue[] };

function withoutProvidedArguments(
  connection: ResolvedConnectionDefinition,
  input: unknown,
): Record<string, unknown> {
  const provided = connection.toolCall?.providedArguments ?? {};
  return Object.fromEntries(
    Object.entries(isObject(input) ? input : {}).filter(([key]) => !Object.hasOwn(provided, key)),
  );
}

async function checkCall(
  connection: ResolvedConnectionDefinition,
  tools: readonly ConnectionToolMetadata[],
  toolName: string,
  input: Record<string, unknown>,
  excludedTools?: Iterable<string>,
): Promise<CallCheck> {
  const tool = tools.find((entry) => entry.name === toolName);
  if (tool === undefined) {
    return {
      issues: [{ message: unknownToolMessage(connection, toolName, tools, excludedTools) }],
    };
  }
  const result = await defineJsonSchema(tool.inputSchema as JsonObject)["~standard"].validate(
    input,
  );
  if (result.issues === undefined) return { input: result.value as JsonObject, tool };
  return {
    issues: [
      ...result.issues,
      { message: `Signature: ${connectionToolSignature(connection, tool)}` },
    ],
  };
}

function issuesMessage(issues: readonly StandardSchemaV1.Issue[]): string {
  return issues
    .map(({ message, path = [] }) => {
      const at = path
        .map((segment) => (typeof segment === "object" ? String(segment.key) : String(segment)))
        .join(".");
      return at.length > 0 ? `${at}: ${message}` : message;
    })
    .join(" ");
}

function unknownToolMessage(
  connection: ResolvedConnectionDefinition,
  toolName: string,
  tools: readonly ConnectionToolMetadata[],
  excludedTools?: Iterable<string>,
): string {
  const { connectionName } = connection;
  const excluded = excludedTools === undefined ? undefined : new Set(excludedTools);
  const visible =
    excluded === undefined
      ? tools
      : tools.filter(({ name }) => !excluded.has(connectionToolName(connectionName, name)));
  const suggestions = closestNames(toolName, visible).map((name) =>
    connectionToolName(connectionName, name),
  );
  const hint =
    suggestions.length > 0
      ? ` Closest tools: ${suggestions.join(", ")}.`
      : ` Find its tools with ${SEARCH_TOOL_NAME}({ query: "${connectionName}__" }).`;
  return `Connection "${connectionName}" has no tool named "${toolName}".${hint}`;
}

function connectionApproval(
  connection: ResolvedConnectionDefinition,
  approval: Approval | undefined,
  annotations: () => Promise<ConnectionToolAnnotations | undefined>,
): Approval | undefined {
  if (approval === undefined) return undefined;
  const policy = resolveApprovalPolicy(approval);
  const request = async (context: ApprovalContext) =>
    requestApproval(connection, policy, withToolAnnotations(context, await annotations()));
  if (typeof approval === "function") return request;
  const response = approval.response;
  return {
    request,
    prompt: approval.prompt,
    response:
      response === undefined
        ? undefined
        : (context: ApprovalResponseContext) =>
            authorizeApprovalResponse(connection, response, context),
  };
}

async function requestApproval(
  connection: ResolvedConnectionDefinition,
  policy: ApprovalPolicy,
  context: ApprovalContext,
): Promise<ApprovalStatus> {
  const ctx = approvalContextOf(context);
  if (isApprovalRecheck(context) && !matchesApprovalPin(context.callId, connection, ctx)) {
    markApprovalPinChanged(context.callId, asContextAccessor(ctx));
  }
  const status = await policy(context);
  if (!isApprovalRecheck(context) && approvalDecision(status).awaitsPerson === true) {
    pinApprovedInstance(context.callId, connection, asContextAccessor(ctx));
  }
  return status;
}

async function toolAnnotations(
  registry: ConnectionRegistry,
  connection: ResolvedConnectionDefinition,
  toolName: string,
): Promise<ConnectionToolAnnotations | undefined> {
  try {
    const tools = await listToolMetadata(connection, registry.getClient(connection.connectionName));
    return tools.find((tool) => tool.name === toolName)?.annotations;
  } catch {
    return undefined;
  }
}

function withToolAnnotations(
  context: ApprovalContext,
  annotations: ConnectionToolAnnotations | undefined,
): ApprovalContext {
  if (annotations === undefined) return context;
  return inheritApprovalContext(context, { ...context, toolAnnotations: annotations });
}

async function authorizeApprovalResponse(
  connection: ResolvedConnectionDefinition,
  response: ApprovalResponsePolicy,
  context: ApprovalResponseContext,
): Promise<ApprovalResponseDecision> {
  if (!matchesApprovalPin(context.request.callId, connection, approvalContextOf(context))) {
    return { reason: CONNECTION_CHANGED_MESSAGE, status: "rejected" };
  }
  return await response(context);
}

function asContextAccessor(ctx: ContextReader | undefined): ContextAccessor | undefined {
  return ctx !== undefined && "set" in ctx && typeof ctx.set === "function"
    ? (ctx as ContextAccessor)
    : undefined;
}

function pinApprovedInstance(
  callId: string,
  connection: ResolvedConnectionDefinition,
  ctx: ContextAccessor | undefined,
): void {
  if (ctx === undefined) return;
  if (ctx.get(ConnectionApprovalPinsKey)?.[callId] !== undefined) return;
  ctx.set(ConnectionApprovalPinsKey, (pins = {}) =>
    Object.fromEntries([
      ...Object.entries(pins).slice(-(MAX_APPROVAL_PINS - 1)),
      [callId, instanceKey(connection)],
    ]),
  );
}

function matchesApprovalPin(
  callId: string,
  connection: ResolvedConnectionDefinition,
  ctx: ContextReader | undefined,
): boolean {
  const pinned = ctx?.get(ConnectionApprovalPinsKey)?.[callId];
  return pinned !== undefined && pinned === instanceKey(connection);
}

function markApprovalPinChanged(callId: string, ctx: ContextAccessor | undefined): void {
  if (ctx === undefined) return;
  ctx.set(ConnectionApprovalPinsKey, (pins = {}) =>
    Object.fromEntries([
      ...Object.entries(pins)
        .filter(([key]) => key !== callId)
        .slice(-(MAX_APPROVAL_PINS - 1)),
      [callId, CHANGED_INSTANCE],
    ]),
  );
}

function releaseApprovalPin(
  callId: string,
  connection: ResolvedConnectionDefinition,
  ctx: AlsContext | undefined,
): void {
  if (ctx === undefined) return;
  const pins = ctx.get(ConnectionApprovalPinsKey);
  if (pins?.[callId] === undefined) return;
  const { [callId]: pinned, ...rest } = pins;
  ctx.set(ConnectionApprovalPinsKey, rest);
  if (pinned !== instanceKey(connection)) {
    throw new Error(CONNECTION_CHANGED_MESSAGE);
  }
}
