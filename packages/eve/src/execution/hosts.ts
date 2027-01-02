import type { DeliverHookPayload, Runtime, SessionAuthContext } from "#channel/types.js";
import {
  logicalSessionToken,
  sessionInboxHookToken,
  type SessionInboxAddress,
} from "#shared/session-inbox-address.js";
import type { CreateRuntime } from "#execution/node-step.js";
import type { AuthorizationCallbackPayload } from "#execution/session-inbox/inbox.js";
import type { SessionLineStore } from "#shared/session-line-store.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { SubscriptionOwners } from "#execution/subscriptions/owners.js";
import { eveGlobal } from "#shared/eve-global.js";
import { HookNotFoundError, isRunNotFound, isRunTargetGone } from "#shared/run-errors.js";

export interface HostedRoute {
  deliver(token: string, payload: unknown): Promise<"delivered" | "gone" | undefined>;
  runEnded(runId: string): boolean | undefined;
  cancelRun(runId: string, reason: string): boolean | undefined;
  stepAttempt?(): number | undefined;
  signInCallbacks?(sessionId: string): SignInCallbacks | undefined;
}

export interface SignInCallbacks {
  readonly callbackBaseUrl: string;
  readonly deliver: DurableHost["deliver"];
}

export type DeliveryAddress =
  | { readonly hook: string }
  | { readonly session: string | SessionInboxAddress }
  | { readonly signIn: string };

export interface DurableHost {
  readonly name: string;
  deliver(to: DeliveryAddress, payload: unknown): Promise<void>;
  runStatus(runId: string): Promise<string>;
  cancelRun(runId: string, reason: string): Promise<void>;
  readonly lineStore: SessionLineStore;
  stepAttempt(): number | undefined;
  callbackBaseUrl(): string | undefined;
  readonly createRuntime: CreateRuntime;
  readonly subscriptions: SubscriptionOwners;
}

export interface InProcessRunRecord {
  readonly attributes: Readonly<Record<string, string>>;
  readonly createdAt: Date;
  readonly expiredAt?: Date;
  readonly runId: string;
  readonly status: "completed" | "running";
}

export interface RegisteredSessionMembers {
  readonly address?: string;
  readonly agent?: string;
  readonly auths: readonly (SessionAuthContext | null | undefined)[];
}

export type SessionMembersReader = (
  sessionId: string,
) => Promise<RegisteredSessionMembers | undefined>;

export interface ToolStubVerificationResult {
  readonly error: string | null;
  readonly matchedRuleIds: readonly string[];
}

export type ToolStubVerificationReader = (
  sessionId: string,
) => Promise<ToolStubVerificationResult | undefined>;

interface Hosts {
  readonly routes: Set<HostedRoute>;
  readonly remoteBindings: Map<string, unknown>;
  readonly runs: Map<string, () => InProcessRunRecord>;
  readonly sessionMembersReaders: Set<SessionMembersReader>;
  readonly toolStubVerificationReaders: Set<ToolStubVerificationReader>;
  readonly streams: Map<string, SessionLineStore>;
  durable?: DurableHost;
  inProcessRuntime?: Runtime;
  subscriptions?: SubscriptionOwners;
}

function hosts(): Hosts {
  return eveGlobal("eve.hosts", () => ({
    remoteBindings: new Map(),
    routes: new Set(),
    runs: new Map(),
    sessionMembersReaders: new Set(),
    toolStubVerificationReaders: new Set(),
    streams: new Map(),
  }));
}

export function registerSessionMembersReader(reader: SessionMembersReader): () => void {
  hosts().sessionMembersReaders.add(reader);
  return () => {
    hosts().sessionMembersReaders.delete(reader);
  };
}

export async function readRegisteredSessionMembers(
  sessionId: string,
): Promise<RegisteredSessionMembers | undefined> {
  for (const reader of hosts().sessionMembersReaders) {
    const resolved = await reader(sessionId);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

export function registerToolStubVerificationReader(reader: ToolStubVerificationReader): () => void {
  hosts().toolStubVerificationReaders.add(reader);
  return () => {
    hosts().toolStubVerificationReaders.delete(reader);
  };
}

export function hasRegisteredToolStubVerificationReaders(): boolean {
  return hosts().toolStubVerificationReaders.size > 0;
}

export async function readRegisteredToolStubVerification(
  sessionId: string,
): Promise<ToolStubVerificationResult | undefined> {
  for (const reader of hosts().toolStubVerificationReaders) {
    const resolved = await reader(sessionId);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

export function registerInProcessRemoteBinding(
  parentSessionId: string,
  childSessionId: string,
  binding: unknown,
): void {
  hosts().remoteBindings.set(`${parentSessionId}\0${childSessionId}`, binding);
}

export function readInProcessRemoteBinding<T = unknown>(
  parentSessionId: string,
  childSessionId: string,
): T | undefined {
  return hosts().remoteBindings.get(`${parentSessionId}\0${childSessionId}`) as T | undefined;
}

export function registerInProcessRun(runId: string, read: () => InProcessRunRecord): () => void {
  hosts().runs.set(runId, read);
  return () => {
    if (hosts().runs.get(runId) === read) hosts().runs.delete(runId);
  };
}

export function readInProcessRun(runId: string): InProcessRunRecord | undefined {
  return hosts().runs.get(runId)?.();
}

export function registerHost(route: HostedRoute): () => void {
  hosts().routes.add(route);
  return () => {
    hosts().routes.delete(route);
  };
}

export function installDurableHost(host: DurableHost): void {
  const state = hosts();
  if (state.durable === undefined) state.durable = host;
  else if (state.durable.name !== host.name)
    throw new Error(
      `This realm's durable host is "${state.durable.name}"; "${host.name}" can't replace it.`,
    );
}

function durableHostFor(id: string): DurableHost {
  const { durable } = hosts();
  if (durable === undefined) throw new HookNotFoundError(id);
  return durable;
}

export function installedDurableHost(): DurableHost | undefined {
  return hosts().durable;
}

export function registerInProcessSubscriptions(owners: SubscriptionOwners): () => void {
  const registry = hosts();
  const previous = registry.subscriptions;
  registry.subscriptions = owners;
  return () => {
    if (registry.subscriptions === owners) {
      registry.subscriptions = previous;
    }
  };
}

export function installedSubscriptionOwners(): SubscriptionOwners | undefined {
  const registry = hosts();
  return registry.subscriptions ?? registry.durable?.subscriptions;
}

export interface ActiveSessionRuntimeOptions {
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly createRuntime?: CreateRuntime;
  readonly nodeId?: string;
}

export type DefaultSessionRuntimeFactory = (options?: ActiveSessionRuntimeOptions) => Runtime;

let defaultSessionRuntimeFactory: DefaultSessionRuntimeFactory | undefined;

export function registerDefaultSessionRuntimeFactory(factory: DefaultSessionRuntimeFactory): void {
  defaultSessionRuntimeFactory = factory;
}

export function registerInProcessRuntime(runtime: Runtime): () => void {
  const registry = hosts();
  const previous = registry.inProcessRuntime;
  registry.inProcessRuntime = runtime;
  return () => {
    if (registry.inProcessRuntime === runtime) {
      registry.inProcessRuntime = previous;
    }
  };
}

export function installedInProcessRuntime(): Runtime | undefined {
  return hosts().inProcessRuntime;
}

export function activeSessionRuntime(options?: ActiveSessionRuntimeOptions): Runtime {
  const inProcess = hosts().inProcessRuntime;
  if (inProcess !== undefined) return inProcess;
  if (options?.compiledArtifactsSource !== undefined) {
    if (options.createRuntime !== undefined) {
      return options.createRuntime({
        compiledArtifactsSource: options.compiledArtifactsSource,
        nodeId: options.nodeId,
      });
    }
    const durable = hosts().durable;
    if (durable !== undefined) {
      return durable.createRuntime({
        compiledArtifactsSource: options.compiledArtifactsSource,
        nodeId: options.nodeId,
      });
    }
  }
  if (defaultSessionRuntimeFactory !== undefined) {
    return defaultSessionRuntimeFactory(options);
  }
  throw new Error("No active session runtime is configured in this process.");
}

export function sessionSignInCallbacks(sessionId: string): SignInCallbacks | undefined {
  for (const route of hosts().routes) {
    const callbacks = route.signInCallbacks?.(sessionId);
    if (callbacks !== undefined) return callbacks;
  }
  const { durable } = hosts();
  const callbackBaseUrl = durable?.callbackBaseUrl();
  return durable === undefined || callbackBaseUrl === undefined
    ? undefined
    : { callbackBaseUrl, deliver: durable.deliver };
}

export function isRetriedStep(): boolean {
  return (stepAttempt() ?? 1) > 1;
}

function stepAttempt(): number | undefined {
  for (const route of hosts().routes) {
    const attempt = route.stepAttempt?.();
    if (attempt !== undefined) return attempt;
  }
  return hosts().durable?.stepAttempt();
}

export async function deliverToHostedHook(token: string, payload: unknown): Promise<boolean> {
  for (const route of hosts().routes) {
    const delivered = await route.deliver(token, payload);
    if (delivered === "delivered") return true;
    if (delivered === "gone") throw new HookNotFoundError(token);
  }
  return false;
}

export function signInDelivery(
  deliver: DurableHost["deliver"],
): (token: string, payload: AuthorizationCallbackPayload) => Promise<void> {
  return (token, payload) => deliver({ signIn: token }, payload);
}

export async function resumeRoutedHook(token: string, payload: unknown): Promise<void> {
  if (!(await deliverToHostedHook(token, payload)))
    await durableHostFor(token).deliver({ hook: token }, payload);
}

export async function resumeRoutedSessionInbox(
  address: string | SessionInboxAddress,
  delivery: DeliverHookPayload,
): Promise<void> {
  const token = sessionInboxHookToken(logicalSessionToken(address));
  if (!(await deliverToHostedHook(token, delivery)))
    await durableHostFor(token).deliver({ session: address }, delivery);
}

function hostedRunEnded(runId: string): boolean | undefined {
  for (const route of hosts().routes) {
    const ended = route.runEnded(runId);
    if (ended !== undefined) return ended;
  }
  return undefined;
}

function isRunning(status: string): boolean {
  return status === "pending" || status === "running";
}

export async function routedRunEnded(runId: string): Promise<boolean> {
  const hosted = hostedRunEnded(runId);
  if (hosted !== undefined) return hosted;
  const durable = hosts().durable;
  return durable === undefined ? true : await durableRunEnded(durable, runId);
}

export async function durableRunEnded(host: DurableHost, runId: string): Promise<boolean> {
  try {
    return !isRunning(await host.runStatus(runId));
  } catch (error) {
    if (isRunNotFound(error)) return false;
    if (isRunTargetGone(error)) return true;
    throw error;
  }
}

export async function routedRunLive(runId: string): Promise<boolean> {
  const hosted = hostedRunEnded(runId);
  if (hosted !== undefined) return !hosted;
  try {
    return isRunning(await durableHostFor(runId).runStatus(runId));
  } catch (error) {
    return !isRunTargetGone(error);
  }
}

export async function cancelRoutedRun(runId: string, reason: string): Promise<boolean> {
  for (const route of hosts().routes) {
    const cancelled = route.cancelRun(runId, reason);
    if (cancelled !== undefined) return cancelled;
  }
  await durableHostFor(runId).cancelRun(runId, reason);
  return true;
}

export function registerSessionLineStore(sessionId: string, store: SessionLineStore): () => void {
  const { streams } = hosts();
  if (streams.has(sessionId)) throw new Error(`Session "${sessionId}" already has a line store.`);
  streams.set(sessionId, store);
  return () => {
    if (streams.get(sessionId) === store) streams.delete(sessionId);
  };
}

export function hasSessionLineStore(sessionId: string): boolean {
  return hosts().streams.has(sessionId);
}

export function sessionLineStore(sessionId: string): SessionLineStore {
  const registered = hosts().streams.get(sessionId);
  if (registered !== undefined) return registered;
  const { durable } = hosts();
  if (durable === undefined) {
    throw Object.assign(new Error(`No host in this realm holds session "${sessionId}".`), {
      name: "WorkflowRunNotFoundError",
    });
  }
  return durable.lineStore;
}
