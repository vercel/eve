import type { SandboxSessionContext, SandboxUsage } from "#public/sandbox/provider.js";
import {
  getVercelSandboxFetch,
  resolveVercelSandboxCredentials,
} from "#sandbox/runtime/bindings/vercel-credentials.js";
import { isVercelSandboxMissingError } from "#sandbox/runtime/bindings/vercel-errors.js";
import { getNamedVercelSandbox } from "#sandbox/runtime/bindings/vercel-lookup.js";
import {
  extractVercelSessionUsage,
  readVercelStoppedSessionUsage,
} from "#sandbox/runtime/bindings/vercel-usage.js";
import type {
  VercelCreateOptions,
  VercelModule,
  VercelSandbox,
} from "#sandbox/runtime/bindings/vercel-sdk-types.js";

export async function deleteNamedVercelSandbox(input: {
  readonly createOptions: VercelCreateOptions;
  readonly pollUsage?: boolean;
  readonly reportStoppedUsage?: SandboxSessionContext["reportStoppedUsage"];
  readonly sandboxModule: VercelModule;
  readonly sandboxName: string;
  readonly signal?: AbortSignal;
}): Promise<SandboxUsage | undefined> {
  const sandbox = await getNamedVercelSandbox({
    createOptions:
      input.signal === undefined
        ? input.createOptions
        : { ...input.createOptions, signal: input.signal },
    sandboxModule: input.sandboxModule,
    sandboxName: input.sandboxName,
  });
  if (sandbox === null) return undefined;
  let usage: SandboxUsage | undefined;
  try {
    if (sandbox.status === "running" || sandbox.status === "pending") {
      const stopResult = await stopVercelSandbox(sandbox, input.signal);
      usage =
        input.pollUsage === true
          ? await readVercelStoppedSessionUsage({
              createOptions: input.createOptions,
              sandbox,
              sandboxModule: input.sandboxModule,
              signal: input.signal,
              stopResult,
            })
          : extractVercelSessionUsage(sandbox, stopResult);
    } else {
      const priorUsage =
        input.pollUsage === true &&
        (sandbox.status === "stopping" || sandbox.status === "snapshotting")
          ? await readVercelStoppedSessionUsage({
              createOptions: input.createOptions,
              sandbox,
              sandboxModule: input.sandboxModule,
              signal: input.signal,
            })
          : extractVercelSessionUsage(sandbox);
      if (priorUsage !== undefined) {
        if (input.reportStoppedUsage !== undefined) {
          input.reportStoppedUsage(priorUsage);
        } else {
          usage = priorUsage;
        }
      }
    }
    await sandbox.delete({ deleteOrphanSnapshots: true, signal: input.signal });
  } catch (error) {
    if (!isVercelSandboxMissingError(error)) throw error;
  }
  return usage;
}

export async function deleteUnusableVercelSandbox(input: {
  readonly createOptions: VercelCreateOptions;
  readonly sandboxModule: VercelModule;
  readonly sandboxName: string;
}): Promise<void> {
  const sandbox = await input.sandboxModule.Sandbox.get({
    ...(await resolveVercelSandboxCredentials(input.createOptions)),
    fetch: getVercelSandboxFetch(input.createOptions),
    name: input.sandboxName,
    resume: false,
  });
  await sandbox.delete({ deleteOrphanSnapshots: true });
}

export async function stopVercelSandbox(
  sandbox: VercelSandbox,
  signal?: AbortSignal,
): Promise<unknown> {
  if (sandbox.status !== "running" && sandbox.status !== "pending") {
    return undefined;
  }
  return await sandbox.stop(signal === undefined ? undefined : { signal });
}

export async function stopVercelSandboxImmediateUsage(
  sandbox: VercelSandbox,
  signal?: AbortSignal,
): Promise<SandboxUsage | undefined> {
  if (sandbox.status !== "running" && sandbox.status !== "pending") {
    return extractVercelSessionUsage(sandbox);
  }
  const stopResult = await sandbox.stop(signal === undefined ? undefined : { signal });
  return extractVercelSessionUsage(sandbox, stopResult);
}

export async function stopVercelSandboxWithUsage(input: {
  readonly createOptions: VercelCreateOptions;
  readonly sandbox: VercelSandbox;
  readonly sandboxModule: VercelModule;
  readonly signal?: AbortSignal;
}): Promise<SandboxUsage | undefined> {
  if (input.sandbox.status !== "running" && input.sandbox.status !== "pending") {
    return extractVercelSessionUsage(input.sandbox);
  }
  const stopResult = await input.sandbox.stop(
    input.signal === undefined ? undefined : { signal: input.signal },
  );
  return await readVercelStoppedSessionUsage({
    createOptions: input.createOptions,
    sandbox: input.sandbox,
    sandboxModule: input.sandboxModule,
    signal: input.signal,
    stopResult,
  });
}
