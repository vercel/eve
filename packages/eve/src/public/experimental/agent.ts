import {
  createAgent as createAgentInternal,
  type CreateAgentInput as InternalCreateAgentInput,
  type CreateAgentToolEntry,
} from "#embed/create-agent.js";
import {
  loadAgent as loadAgentInternal,
  type LoadAgentOptions as InternalLoadAgentOptions,
} from "#embed/load-agent.js";
import {
  createSession as createSessionInternal,
  type EmbeddedSession as InternalEmbeddedSession,
  type EmbeddedSessionOptions as InternalEmbeddedSessionOptions,
} from "#embed/session.js";
import type { SessionStorage as InternalSessionStorage } from "#execution/actors/session-storage.js";
import {
  memorySessions,
  storeSessions,
  type StoreSessionsOptions,
} from "#execution/actors/sessions.js";
import {
  localWorldSessions,
  type LocalWorldSessionsOptions,
} from "#execution/actors/world-sessions.js";
import type { StoreActorsOptions as InternalStoreActorsOptions } from "#execution/actors/store-actors.js";
import type { Sessions as InternalSessions } from "#platform/entities.js";
import type {
  AgentCompactionDefinition,
  AgentLimitsDefinition,
  AgentModelDefinition,
  AgentModelOptionsDefinition,
  AgentReasoningDefinition,
} from "#public/definitions/agent.js";
import type { InstructionsDefinition } from "#public/definitions/instructions.js";
import type { SkillDefinition } from "#public/definitions/skill.js";
import type { SessionAgent as InternalSessionAgent } from "#runtime/sessions/session-agent.js";

/** Loaded agent handle returned by `loadAgent()`. */
export type SessionAgent = InternalSessionAgent;

/** Embedded session handle returned by `createSession()`. */
export type EmbeddedSession = InternalEmbeddedSession;

/** Durable session host returned by `localWorld()`, `store()`, or `memory()`. */
export type Sessions = InternalSessions;

/** Key-value storage contract accepted by `store()`. */
export type SessionStorage = InternalSessionStorage;

/** Fencing and polling options shared by key-value session hosts. */
export type StoreActorsOptions = InternalStoreActorsOptions;

/** Platform configuration accepted by `loadAgent()`. */
export interface AgentPlatform {
  /** Session host that persists turns across restarts; omit for ephemeral in-memory sessions. */
  readonly sessions?: Sessions;
}

/** Options for defining an agent inline in code with `createAgent()`. */
export interface CreateAgentOptions {
  /** Agent identifier used in logs and traces; defaults to `"agent"`. */
  readonly name?: string;
  /** Model ID, provider model, or `defineDynamic()` model selector. */
  readonly model: AgentModelDefinition;
  /** Optional model context window override in tokens. */
  readonly modelContextWindowTokens?: number;
  /** Optional model provider options. */
  readonly modelOptions?: AgentModelOptionsDefinition;
  /** System instructions string, or a `defineInstructions()` definition. */
  readonly instructions?: string | InstructionsDefinition;
  /** Tools keyed by name, each defined with `defineTool()`. */
  readonly tools?: Readonly<Record<string, CreateAgentToolEntry>>;
  /** Skills keyed by name, each defined with `defineSkill()`. */
  readonly skills?: Readonly<Record<string, SkillDefinition>>;
  /** Reasoning configuration forwarded to the model. */
  readonly reasoning?: AgentReasoningDefinition;
  /** Session and usage limits. */
  readonly limits?: AgentLimitsDefinition;
  /** Context compaction configuration. */
  readonly compaction?: AgentCompactionDefinition;
  /** Platform configuration for the agent, such as a durable `sessions` host. */
  readonly platform?: AgentPlatform;
}

/** Options for loading an authored agent directory from disk. */
export interface LoadAgentOptions {
  /** Workspace root containing the agent directory; defaults to the parent of `agentRoot`. */
  readonly appRoot?: string;
  /** Cache-busting token for reloading an agent after edits on disk. */
  readonly cacheBust?: string;
  /** Platform configuration for the loaded agent, such as a durable `sessions` host. */
  readonly platform?: AgentPlatform;
}

/** Options for opening or resuming an embedded session. */
export interface CreateSessionOptions {
  /** Stable key used to resume an existing session when the agent runs on a durable `sessions` host. */
  readonly key?: string;
}

/** Options for `store()`: fencing, polling, and how a host wakes parked sessions. */
export interface StoreOptions extends StoreActorsOptions {
  /** Asks the host to wake an actor now or at `at`; omit to wake actors in this process. */
  readonly wake?: StoreSessionsOptions["wake"];
}

/** Options for `localWorld()`: where session data is stored on disk. */
export interface LocalWorldOptions extends LocalWorldSessionsOptions {
  /** Directory that holds local Workflow world data; defaults to `.eve/sessions`. */
  readonly dataDir?: string;
}

/** Creates an agent inline in code for in-process or local-persistent execution without an `agent/` directory on disk. */
export async function createAgent(options: CreateAgentOptions): Promise<SessionAgent> {
  const internal: InternalCreateAgentInput = {
    model: options.model,
    ...(options.name !== undefined && { name: options.name }),
    ...(options.modelContextWindowTokens !== undefined && {
      modelContextWindowTokens: options.modelContextWindowTokens,
    }),
    ...(options.modelOptions !== undefined && { modelOptions: options.modelOptions }),
    ...(options.instructions !== undefined && { instructions: options.instructions }),
    ...(options.tools !== undefined && { tools: options.tools }),
    ...(options.skills !== undefined && { skills: options.skills }),
    ...(options.reasoning !== undefined && { reasoning: options.reasoning }),
    ...(options.limits !== undefined && { limits: options.limits }),
    ...(options.compaction !== undefined && { compaction: options.compaction }),
    ...(options.platform !== undefined && { platform: options.platform }),
  };
  return await createAgentInternal(internal);
}

/** Loads an authored `agent/` directory from disk for in-process or local-persistent execution. */
export async function loadAgent(
  agentRoot: string,
  options: LoadAgentOptions = {},
): Promise<SessionAgent> {
  const internal: InternalLoadAgentOptions = {
    ...(options.appRoot !== undefined && { appRoot: options.appRoot }),
    ...(options.cacheBust !== undefined && { cacheBust: options.cacheBust }),
    ...(options.platform !== undefined && { platform: options.platform }),
  };
  return await loadAgentInternal(agentRoot, internal);
}

/** Opens a new session for `agent`, or resumes the existing session for `key` when the agent uses a durable `sessions` host. */
export async function createSession(
  agent: SessionAgent,
  options: CreateSessionOptions = {},
): Promise<EmbeddedSession> {
  const internal: InternalEmbeddedSessionOptions = {
    ...(options.key !== undefined && { key: options.key }),
  };
  return await createSessionInternal(agent, internal);
}

/** Runs sessions on any key-value `SessionStorage` implementation without Workflow replay. */
export function store(storage: SessionStorage, options: StoreOptions = {}): Sessions {
  return storeSessions(storage, options);
}

/** Runs sessions in this process's memory on the actor engine. */
export function memory(options?: StoreOptions): Sessions {
  return memorySessions(options);
}

/** Runs sessions on a local Workflow world stored on disk without Workflow replay. */
export function localWorld(options: LocalWorldOptions = {}): Sessions {
  return localWorldSessions(options);
}
