import { z } from "#compiled/zod/index.js";
import { createPromptCommandOutput, withPhase, type ChannelSetupLog } from "#setup/cli/index.js";
import type { ProcessOutputHandler } from "#setup/primitives/process-output.js";
import {
  runVercel,
  runVercelCaptureStdout,
  type RunVercelCaptureResult,
  type RunVercelOptions,
} from "#setup/primitives/run-vercel.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";

export const CONNECT_MUTATION_TIMEOUT_MS = 2 * 60_000;

export type ConnectTriggerAttachmentResult =
  | { state: "attached" }
  | { state: "detach-failed" }
  | { state: "attach-failed" };

export interface ConnectConnectorRef {
  id: string;
  uid: string;
}

export interface ConnectProvisioningDeps {
  runVercel: (args: string[], options: RunVercelOptions) => Promise<boolean>;
  runVercelCaptureStdout: (
    args: string[],
    options: RunVercelOptions,
  ) => Promise<RunVercelCaptureResult>;
}

const BaseConnectorSchema = z.object({
  id: z.string().min(1),
  uid: z.string().min(1),
});

const AppConnectorSchema = BaseConnectorSchema.extend({
  supportedSubjectTypes: z.array(z.string()).refine((types) => types.includes("app")),
});

export function parseCreatedConnector(
  stdout: string,
  options?: { requireAppSubject?: boolean },
): ConnectConnectorRef | undefined {
  try {
    const schema = options?.requireAppSubject ? AppConnectorSchema : BaseConnectorSchema;
    const parsed = schema.safeParse(JSON.parse(stdout));
    return parsed.success ? { id: parsed.data.id, uid: parsed.data.uid } : undefined;
  } catch {
    return undefined;
  }
}

export function formatVercelFailure(result: RunVercelCaptureResult, prefix: string): string {
  const detail = [result.stderr, result.stdout]
    .map((output) => output?.trim())
    .find((output): output is string => output !== undefined && output.length > 0);
  return detail ? `${prefix}:\n${detail}` : `${prefix}.`;
}

export function formatConnectAttachCommand(input: {
  connectorUid: string;
  projectId: string;
  orgId: string;
  triggerPath: string;
  environment?: string;
}): string {
  const env = input.environment ?? "production";
  return `vercel connect attach ${input.connectorUid} --project ${input.projectId} --environment ${env} --triggers --trigger-path ${input.triggerPath} --yes --scope ${input.orgId}`;
}

export async function replaceConnectTrigger(options: {
  connectorUid: string;
  projectRoot: string;
  triggerPath: string;
  onOutput: ProcessOutputHandler;
  projectId?: string;
  orgId?: string;
  environment?: string;
  signal?: AbortSignal;
  deps?: { runVercel: (args: string[], options: RunVercelOptions) => Promise<boolean> };
}): Promise<ConnectTriggerAttachmentResult> {
  const run = options.deps?.runVercel ?? runVercel;
  const runOptions: RunVercelOptions = {
    cwd: options.projectRoot,
    onOutput: options.onOutput,
    nonInteractive: true,
    timeoutMs: CONNECT_MUTATION_TIMEOUT_MS,
    signal: options.signal,
  };
  const detachArgs = ["connect", "detach", options.connectorUid];
  if (options.projectId !== undefined) detachArgs.push("--project", options.projectId);
  detachArgs.push("--yes");
  if (options.orgId !== undefined) detachArgs.push("--scope", options.orgId);
  if (!(await run(detachArgs, runOptions))) return { state: "detach-failed" };

  const attachArgs = ["connect", "attach", options.connectorUid];
  if (options.projectId !== undefined) attachArgs.push("--project", options.projectId);
  if (options.environment !== undefined) attachArgs.push("--environment", options.environment);
  attachArgs.push("--triggers", "--trigger-path", options.triggerPath, "--yes");
  if (options.orgId !== undefined) attachArgs.push("--scope", options.orgId);
  return (await run(attachArgs, runOptions)) ? { state: "attached" } : { state: "attach-failed" };
}

export async function findConnectConnector(input: {
  service: string;
  slug: string;
  project: VercelProjectReference;
  projectRoot: string;
  signal?: AbortSignal;
  deps?: Pick<ConnectProvisioningDeps, "runVercelCaptureStdout">;
}): Promise<ConnectConnectorRef | undefined> {
  const capture = input.deps?.runVercelCaptureStdout ?? runVercelCaptureStdout;
  const result = await capture(
    [
      "connect",
      "list",
      "--all-projects",
      "--service",
      input.service,
      "-F",
      "json",
      "--scope",
      input.project.orgId,
    ],
    { cwd: input.projectRoot, nonInteractive: true, signal: input.signal },
  );
  if (!result.ok) return undefined;
  try {
    const parsed = JSON.parse(result.stdout) as { connectors?: unknown };
    if (!Array.isArray(parsed.connectors)) return undefined;
    const expectedUid = `${input.service}/${input.slug}`;
    const connector = parsed.connectors.find(
      (value): value is Record<string, unknown> =>
        typeof value === "object" &&
        value !== null &&
        (value as { uid?: unknown }).uid === expectedUid,
    );
    return typeof connector?.id === "string" ? { id: connector.id, uid: expectedUid } : undefined;
  } catch {
    return undefined;
  }
}

export async function attachConnectTrigger(input: {
  label: string;
  connectorUid: string;
  triggerPath: string;
  phase: string;
  project: VercelProjectReference;
  projectRoot: string;
  log: ChannelSetupLog;
  onOutput?: ProcessOutputHandler;
  mode?: "replace" | "attach-only";
  attachFailureDetail?: string;
  detachFailureDetail?: string;
  signal?: AbortSignal;
  deps?: Pick<ConnectProvisioningDeps, "runVercel">;
}): Promise<void> {
  const onOutput = input.onOutput ?? createPromptCommandOutput(input.log);
  const run = input.deps?.runVercel ?? runVercel;
  const attachCommand = formatConnectAttachCommand({
    connectorUid: input.connectorUid,
    projectId: input.project.projectId,
    orgId: input.project.orgId,
    triggerPath: input.triggerPath,
  });

  if (input.mode === "attach-only") {
    const attachArgs = [
      "connect",
      "attach",
      input.connectorUid,
      "--project",
      input.project.projectId,
      "--environment",
      "production",
      "--triggers",
      "--trigger-path",
      input.triggerPath,
      "--yes",
      "--scope",
      input.project.orgId,
    ];
    const attached = await withPhase(input.log, input.phase, () =>
      run(attachArgs, {
        cwd: input.projectRoot,
        nonInteractive: true,
        onOutput,
        signal: input.signal,
      }),
    );
    input.signal?.throwIfAborted();
    if (!attached) {
      throw new Error(
        input.attachFailureDetail ??
          `${input.label} connector was created, but its trigger destination could not be registered. Run \`${attachCommand}\`.`,
      );
    }
    return;
  }

  const attachment = await withPhase(input.log, input.phase, () =>
    replaceConnectTrigger({
      connectorUid: input.connectorUid,
      projectRoot: input.projectRoot,
      projectId: input.project.projectId,
      orgId: input.project.orgId,
      environment: "production",
      triggerPath: input.triggerPath,
      onOutput,
      signal: input.signal,
      deps: { runVercel: run },
    }),
  );
  input.signal?.throwIfAborted();
  if (attachment.state === "attached") return;
  if (attachment.state === "detach-failed") {
    throw new Error(
      input.detachFailureDetail ??
        `${input.label} connector was created, but its default trigger destination could not be removed. Run \`vercel connect detach ${input.connectorUid} --project ${input.project.projectId} --yes --scope ${input.project.orgId}\`, then \`${attachCommand}\`.`,
    );
  }
  throw new Error(
    input.attachFailureDetail ??
      `${input.label} connector was created, but its trigger could not be attached. Run \`${attachCommand}\`.`,
  );
}

export async function provisionConnectConnector(input: {
  label: string;
  service: string;
  name: string;
  triggerPath: string;
  createPhase: string;
  attachPhase: string;
  project: VercelProjectReference;
  projectRoot: string;
  log: ChannelSetupLog;
  connectorType?: string;
  connectionMethod?: string;
  stdin?: string;
  triggers?: boolean;
  triggerEvents?: readonly string[];
  requireAppSubject?: boolean;
  attachMode?: "replace" | "attach-only";
  suppressUrlOutput?: boolean;
  invalidConnectorMessage?: string;
  attachFailureDetail?: string;
  afterCreate?: (context: {
    connector: ConnectConnectorRef;
    stdout: string;
    onOutput: ProcessOutputHandler;
    deps: ConnectProvisioningDeps;
  }) => Promise<void>;
  signal?: AbortSignal;
  deps?: ConnectProvisioningDeps;
}): Promise<{ connector: ConnectConnectorRef; stdout: string; onOutput: ProcessOutputHandler }> {
  const deps = input.deps ?? { runVercel, runVercelCaptureStdout };
  const baseOutput = createPromptCommandOutput(input.log);
  const onOutput: ProcessOutputHandler = input.suppressUrlOutput
    ? (line) => {
        if (URL.parse(line.text) !== null) return;
        baseOutput(line);
      }
    : baseOutput;

  const args = ["connect", "create", input.service];
  if (input.connectorType !== undefined) {
    args.push("--connector-type", input.connectorType);
    if (input.stdin !== undefined) args.push("--data", "@-");
  }
  args.push("--name", input.name);
  if (input.connectionMethod !== undefined) {
    args.push("--connection-method", input.connectionMethod);
    if (input.stdin !== undefined) args.push("--data", "@-");
  }
  if (input.triggers !== false) {
    args.push("--triggers");
    for (const event of input.triggerEvents ?? []) args.push("--trigger-event", event);
  }
  args.push("-F", "json", "--scope", input.project.orgId);

  const result = await withPhase(input.log, input.createPhase, () =>
    deps.runVercelCaptureStdout(args, {
      cwd: input.projectRoot,
      nonInteractive: true,
      onOutput,
      signal: input.signal,
      stdin: input.stdin,
    }),
  );
  input.signal?.throwIfAborted();
  if (!result.ok) {
    throw new Error(formatVercelFailure(result, `${input.label} connector creation failed`));
  }
  const connector = parseCreatedConnector(result.stdout, {
    requireAppSubject: input.requireAppSubject,
  });
  if (connector === undefined) {
    throw new Error(
      input.invalidConnectorMessage ?? `Vercel returned an invalid ${input.label} connector.`,
    );
  }

  if (input.afterCreate !== undefined) {
    await input.afterCreate({ connector, stdout: result.stdout, onOutput, deps });
    input.signal?.throwIfAborted();
  }

  await attachConnectTrigger({
    label: input.label,
    connectorUid: connector.uid,
    triggerPath: input.triggerPath,
    phase: input.attachPhase,
    project: input.project,
    projectRoot: input.projectRoot,
    log: input.log,
    onOutput,
    mode: input.attachMode,
    attachFailureDetail: input.attachFailureDetail,
    signal: input.signal,
    deps,
  });

  return { connector, stdout: result.stdout, onOutput };
}
