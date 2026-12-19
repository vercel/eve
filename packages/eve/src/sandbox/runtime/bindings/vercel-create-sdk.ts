import {
  getVercelSandboxFetch,
  resolveVercelSandboxCredentials,
} from "#sandbox/runtime/bindings/vercel-credentials.js";
import { VERCEL_EVE_SANDBOX_IMAGE } from "#sandbox/runtime/bindings/eve-image.js";
import type {
  VercelCreateOptions,
  VercelModule,
  VercelSandbox,
} from "#sandbox/runtime/bindings/vercel-sdk-types.js";

export type VercelSandboxCreateParams = VercelCreateOptions & {
  readonly name: string;
  readonly persistent: boolean;
  readonly source?: VercelCreateOptions["source"];
  tags?: Record<string, string> | undefined;
} & VercelSandboxInternalCreateOptions;

type VercelSandboxInternalCreateOptions = {
  readonly [key: `__${string}`]: unknown;
};

export type CreateVercelSandbox = (input: {
  readonly createOptions: VercelSandboxCreateParams;
  readonly sandboxModule: VercelModule;
}) => Promise<VercelSandbox>;

export async function createVercelEveImageSandbox(input: {
  readonly createOptions: VercelSandboxCreateParams;
  readonly sandboxModule: VercelModule;
}): Promise<VercelSandbox> {
  const { architecture, image, source, ...createOptions } = input.createOptions;
  const options = {
    ...createOptions,
    ...(await resolveVercelSandboxCredentials(input.createOptions)),
    fetch: getVercelSandboxFetch(input.createOptions),
  };

  if (source?.type === "snapshot") {
    return await input.sandboxModule.Sandbox.create({ ...options, source });
  }
  const createParams: Parameters<typeof input.sandboxModule.Sandbox.create>[0] = {
    ...options,
    source,
    image: image ?? VERCEL_EVE_SANDBOX_IMAGE,
  };
  if (architecture !== undefined) createParams.architecture = architecture;
  return await input.sandboxModule.Sandbox.create(createParams);
}
