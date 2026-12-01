import {
  provisionConnectConnector,
  type ConnectConnectorRef,
  type ConnectProvisioningDeps,
} from "#setup/connect-provisioning.js";
import type { ChannelSetupLog } from "#setup/cli/index.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";

export interface ChannelConnectorInput {
  log: ChannelSetupLog;
  project: VercelProjectReference;
  projectRoot: string;
  signal?: AbortSignal;
  slug: string;
  deps?: ConnectProvisioningDeps;
}

type ProvisionOptions = Parameters<typeof provisionConnectConnector>[0];
type CreatedContext = Parameters<NonNullable<ProvisionOptions["afterCreate"]>>[0];
type PerCallOption = "afterCreate" | "deps" | "log" | "name" | "project" | "projectRoot" | "signal";

export type ChannelConnectorSpec<Input extends ChannelConnectorInput> = Omit<
  ProvisionOptions,
  PerCallOption | "stdin"
> & {
  afterCreate?(input: Input, created: CreatedContext): Promise<void>;
  mapError?(error: unknown): unknown;
  name?(input: Input): string;
  stdin?(input: Input): string | undefined;
};

export async function provisionChannelConnector<Input extends ChannelConnectorInput>(
  spec: ChannelConnectorSpec<Input>,
  input: Input,
): Promise<ConnectConnectorRef> {
  const { afterCreate, mapError, name, stdin, ...config } = spec;
  try {
    const { connector } = await provisionConnectConnector({
      ...config,
      name: name?.(input) ?? input.slug,
      stdin: stdin?.(input),
      log: input.log,
      project: input.project,
      projectRoot: input.projectRoot,
      signal: input.signal,
      deps: input.deps,
      afterCreate:
        afterCreate === undefined
          ? undefined
          : async (created) => await afterCreate(input, created),
    });
    return connector;
  } catch (error) {
    if (mapError !== undefined) throw mapError(error);
    throw error;
  }
}
