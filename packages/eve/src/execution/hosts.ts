import type { DeliverHookPayload, Runtime } from "#channel/types.js";
import {
  logicalSessionToken,
  sessionInboxHookToken,
  type SessionInboxAddress,
} from "#shared/session-inbox-address.js";
import type { CreateRuntime } from "#execution/node-step.js";
import type { AuthorizationCallbackPayload } from "#execution/session-inbox/inbox.js";
import type { SessionLineStore } from "#shared/session-line-store.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { SubscriptionOwners } from "#runtime/subscriptions/owners.js";
import { eveGlobal } from "#shared/eve-global.js";
import { HookNotFoundError, isRunNotFound, isRunTargetGone } from "#shared/run-errors.js";

export type SessionUploadReadResult =
  | { readonly kind: "ok"; readonly bytes: Uint8Array }
  | { readonly kind: "missing" }
  | { readonly kind: "too-large"; readonly byteLength: number };

export interface SessionUploadStore {
  read(sessionId: string, uploadId: string, maxBytes: number): Promise<SessionUploadReadResult>;
}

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
  readonly uploadStore?: SessionUploadStore;
}

export interface InProcessRunRecord {
  readonly attributes: Readonly<Record<string, string>>;
  readonly createdAt: Date;
  readonly expiredAt?: Date;
  readonly runId: string;
  readonly status: "completed" | "running";
}

interface Hosts {
  readonly routes: Set<HostedRoute>;
  readonly remoteBindings: Map<string, unknown>;
  readonly runs: Map<string, () => InProcessRunRecord>;
  readonly streams: Map<string, SessionLineStore>;
  readonly uploads: Map<string, SessionUploadStore>;
  durable?: DurableHost;
  inProcessRuntime?: Runtime;
  subscriptions?: SubscriptionOwners;
}

function hosts(): Hosts {
  return eveGlobal("eve.hosts", () => ({
    remoteBindings: new Map(),
    routes: new Set(),
    runs: new Map(),
    streams: new Map(),
    uploads: new Map(),
  }));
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

const IN_PROCESS_SUBSCRIPTIONS_SYMBOL = Symbol.for("eve.in-process-subscriptions");

export function registerInProcessSubscriptions(owners: SubscriptionOwners): () => void {
  const registry = hosts();
  const previous = registry.subscriptions;
  registry.subscriptions = owners;
  (globalThis as Record<PropertyKey, unknown>)[IN_PROCESS_SUBSCRIPTIONS_SYMBOL] = owners;
  return () => {
    if (registry.subscriptions === owners) {
      registry.subscriptions = previous;
      (globalThis as Record<PropertyKey, unknown>)[IN_PROCESS_SUBSCRIPTIONS_SYMBOL] = previous;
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

export function registerSessionUploadStore(
  sessionId: string,
  store: SessionUploadStore,
): () => void {
  const { uploads } = hosts();
  uploads.set(sessionId, store);
  return () => {
    if (uploads.get(sessionId) === store) uploads.delete(sessionId);
  };
}

export async function readSessionUpload(
  sessionId: string,
  uploadId: string,
  maxBytes: number,
): Promise<SessionUploadReadResult> {
  const registered = hosts().uploads.get(sessionId);
  if (registered !== undefined) return await registered.read(sessionId, uploadId, maxBytes);
  const durableStore = hosts().durable?.uploadStore;
  if (durableStore !== undefined) return await durableStore.read(sessionId, uploadId, maxBytes);
  return { kind: "missing" };
}
