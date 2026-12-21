import { createPromptCommandOutput, withPhase, type ChannelSetupLog } from "#setup/cli/index.js";
import type { ProcessOutputHandler } from "#setup/primitives/process-output.js";
import {
  runVercel,
  runVercelCaptureStdout,
  type RunVercelOptions,
} from "#setup/primitives/run-vercel.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";
import { z } from "#compiled/zod/index.js";

export const CONNECT_MUTATION_TIMEOUT_MS = 2 * 60_000;

export type ConnectTriggerAttachmentResult =
  | { state: "attached" }
  | { state: "detach-failed" }
  | { state: "attach-failed" };

export interface ConnectConnectorRef {
  id: string;
  uid: string;
}

export interface ConnectConnectorDeps {
  runVercel: typeof runVercel;
  runVercelCaptureStdout: typeof runVercelCaptureStdout;
}

const defaultConnectConnectorDeps: ConnectConnectorDeps = {
  runVercel,
  runVercelCaptureStdout,
};

const ConnectConnectorRefSchema = z.object({
  id: z.string().min(1),
  uid: z.string().min(1),
});

const AppConnectConnectorRefSchema = ConnectConnectorRefSchema.extend({
  supportedSubjectTypes: z.array(z.string()).refine((types) => types.includes("app")),
});

export function parseCreatedConnectConnector(
  stdout: string,
  options?: { requireAppSubject?: boolean },
): ConnectConnectorRef | undefined {
  try {
    const schema =
      options?.requireAppSubject === false
        ? ConnectConnectorRefSchema
        : AppConnectConnectorRefSchema;
    const parsed = schema.safeParse(JSON.parse(stdout));
    return parsed.success ? { id: parsed.data.id, uid: parsed.data.uid } : undefined;
  } catch {
    return undefined;
  }
}

interface ReplaceConnectTriggerOptions {
  connectorUid: string;
  projectRoot: string;
  triggerPath: string;
  onOutput: ProcessOutputHandler;
  projectId?: string;
  orgId?: string;
  environment?: string;
  signal?: AbortSignal;
  deps?: { runVercel: (args: string[], options: RunVercelOptions) => Promise<boolean> };
}

export async function replaceConnectTrigger(
  options: ReplaceConnectTriggerOptions,
): Promise<ConnectTriggerAttachmentResult> {
  const run = options.deps?.runVercel ?? runVercel;
  const detachArgs = ["connect", "detach", options.connectorUid];
  if (options.projectId !== undefined) detachArgs.push("--project", options.projectId);
  detachArgs.push("--yes");
  if (options.orgId !== undefined) detachArgs.push("--scope", options.orgId);
  const detached = await run(detachArgs, {
    cwd: options.projectRoot,
    onOutput: options.onOutput,
    nonInteractive: true,
    timeoutMs: CONNECT_MUTATION_TIMEOUT_MS,
    signal: options.signal,
  });
  if (!detached) return { state: "detach-failed" };

  const attachArgs = ["connect", "attach", options.connectorUid];
  if (options.projectId !== undefined) attachArgs.push("--project", options.projectId);
  if (options.environment !== undefined) attachArgs.push("--environment", options.environment);
  attachArgs.push("--triggers", "--trigger-path", options.triggerPath, "--yes");
  if (options.orgId !== undefined) attachArgs.push("--scope", options.orgId);
  const attached = await run(attachArgs, {
    cwd: options.projectRoot,
    onOutput: options.onOutput,
    nonInteractive: true,
    timeoutMs: CONNECT_MUTATION_TIMEOUT_MS,
    signal: options.signal,
  });
  return attached ? { state: "attached" } : { state: "attach-failed" };
}

interface AttachConnectTriggerOptions {
  connectorUid: string;
  label: string;
  phase: string;
  project: VercelProjectReference;
  projectRoot: string;
  triggerPath: string;
  log: ChannelSetupLog;
  onOutput?: ProcessOutputHandler;
  replace?: boolean;
  subject?: "created" | "found";
  signal?: AbortSignal;
  deps?: ConnectConnectorDeps;
}

export async function attachConnectTrigger(options: AttachConnectTriggerOptions): Promise<void> {
  const deps = options.deps ?? defaultConnectConnectorDeps;
  const onOutput = options.onOutput ?? createPromptCommandOutput(options.log);
  const subject = options.subject ?? "created";
  const attachArgs = [
    "connect",
    "attach",
    options.connectorUid,
    "--project",
    options.project.projectId,
    "--environment",
    "production",
    "--triggers",
    "--trigger-path",
    options.triggerPath,
    "--yes",
    "--scope",
    options.project.orgId,
  ];
  const attachCommand = `vercel ${attachArgs.join(" ")}`;

  if (options.replace === false) {
    const attached = await withPhase(options.log, options.phase, () =>
      deps.runVercel(attachArgs, {
        cwd: options.projectRoot,
        nonInteractive: true,
        onOutput,
        timeoutMs: CONNECT_MUTATION_TIMEOUT_MS,
        signal: options.signal,
      }),
    );
    options.signal?.throwIfAborted();
    if (!attached) {
      throw new Error(
        `${options.label} connector was ${subject}, but its trigger could not be attached. Run \`${attachCommand}\`.`,
      );
    }
    return;
  }

  const attachment = await withPhase(options.log, options.phase, () =>
    replaceConnectTrigger({
      connectorUid: options.connectorUid,
      projectRoot: options.projectRoot,
      projectId: options.project.projectId,
      orgId: options.project.orgId,
      environment: "production",
      triggerPath: options.triggerPath,
      onOutput,
      signal: options.signal,
      deps,
    }),
  );
  options.signal?.throwIfAborted();
  if (attachment.state === "attached") return;
  if (attachment.state === "detach-failed") {
    throw new Error(
      `${options.label} connector was ${subject}, but its default trigger destination could not be removed. Run \`vercel connect detach ${options.connectorUid} --project ${options.project.projectId} --yes --scope ${options.project.orgId}\`, then \`${attachCommand}\`.`,
    );
  }
  throw new Error(
    `${options.label} connector was ${subject}, but its trigger could not be attached. Run \`${attachCommand}\`.`,
  );
}

interface CreateConnectConnectorOptions<
  T extends ConnectConnectorRef,
  TResult extends ConnectConnectorRef,
> {
  service: string;
  label: string;
  name: string;
  triggerPath: string;
  attachPhase: string;
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  connectorType?: string;
  connectionMethod?: string;
  stdin?: string;
  createWithTriggers?: boolean;
  triggerEvents?: readonly string[];
  triggerInput?: Readonly<Record<string, unknown>>;
  requireAppSubject?: boolean;
  onOutput?: ProcessOutputHandler;
  parse?: (stdout: string) => T | undefined;
  afterCreate?: (
    connector: T,
    context: { deps: ConnectConnectorDeps; onOutput: ProcessOutputHandler },
  ) => Promise<TResult>;
  signal?: AbortSignal;
  deps?: ConnectConnectorDeps;
}

export async function createConnectConnector<
  T extends ConnectConnectorRef = ConnectConnectorRef,
  TResult extends ConnectConnectorRef = T,
>(
  options: CreateConnectConnectorOptions<T, TResult> & {
    afterCreate: NonNullable<CreateConnectConnectorOptions<T, TResult>["afterCreate"]>;
  },
): Promise<TResult>;
export async function createConnectConnector<T extends ConnectConnectorRef = ConnectConnectorRef>(
  options: CreateConnectConnectorOptions<T, T> & { afterCreate?: undefined },
): Promise<T>;
export async function createConnectConnector<
  T extends ConnectConnectorRef = ConnectConnectorRef,
  TResult extends ConnectConnectorRef = T,
>(options: CreateConnectConnectorOptions<T, TResult>): Promise<T | TResult> {
  const deps = options.deps ?? defaultConnectConnectorDeps;
  const onOutput = options.onOutput ?? createPromptCommandOutput(options.log);
  const createWithTriggers = options.createWithTriggers ?? true;
  const command = ["connect", "create", options.service, "--name", options.name];
  if (options.connectorType !== undefined) {
    command.push("--connector-type", options.connectorType);
  }
  if (options.connectionMethod !== undefined) {
    command.push("--connection-method", options.connectionMethod);
  }
  if (options.stdin !== undefined) {
    command.push("--data", "@-");
  }
  if (createWithTriggers) {
    command.push(
      "--triggers",
      ...(options.triggerEvents ?? []).flatMap((event) => ["--trigger-event", event]),
      ...(options.triggerInput === undefined
        ? []
        : ["--trigger-input", JSON.stringify(options.triggerInput)]),
    );
  }
  command.push("-F", "json", "--scope", options.project.orgId);

  const captureOptions: RunVercelOptions = {
    cwd: options.projectRoot,
    nonInteractive: true,
    onOutput,
    signal: options.signal,
  };
  if (options.stdin !== undefined) {
    captureOptions.stdin = options.stdin;
  }

  const result = await withPhase(options.log, `Creating ${options.label} connector...`, () =>
    deps.runVercelCaptureStdout(command, captureOptions),
  );
  options.signal?.throwIfAborted();
  if (!result.ok) {
    const detail = [result.stderr, result.stdout]
      .map((value) => value?.trim())
      .find((value): value is string => value !== undefined && value.length > 0);
    throw new Error(
      detail
        ? `${options.label} connector creation failed:\n${detail}`
        : `${options.label} connector creation failed.`,
    );
  }
  const created = options.parse
    ? options.parse(result.stdout)
    : (parseCreatedConnectConnector(result.stdout, {
        requireAppSubject: options.requireAppSubject ?? true,
      }) as T | undefined);
  if (created === undefined) {
    throw new Error(`Vercel returned an invalid ${options.label} connector.`);
  }

  const connector = options.afterCreate
    ? await options.afterCreate(created, { deps, onOutput })
    : created;
  await attachConnectTrigger({
    connectorUid: connector.uid,
    label: options.label,
    phase: options.attachPhase,
    project: options.project,
    projectRoot: options.projectRoot,
    triggerPath: options.triggerPath,
    log: options.log,
    onOutput,
    replace: createWithTriggers,
    signal: options.signal,
    deps,
  });
  return connector;
}
