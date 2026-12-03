import extension from "../extension.ts";
import { AhpHost } from "./host.ts";
import {
  createAhpChannelInternal,
  hostOptions,
  type AhpChannel,
  type AhpChannelConfig,
} from "./create.ts";

/**
 * An eve channel that serves the Agent Host Protocol (AHP 1.1.0) over a
 * native `WS()` route. Registered from your agent's own files, it uses the
 * default agent identity; mount the `@eve/ahp` extension to configure it.
 */
export function ahpChannel(config: AhpChannelConfig = {}): AhpChannel {
  const settings = { ...extension.config, ...config };
  const host = new AhpHost(hostOptions(settings));
  return createAhpChannelInternal(settings, host).channel;
}

export type {
  AhpChannel,
  AhpChannelConfig,
  AhpChannelMetadata,
  AhpReceiveTarget,
} from "./create.ts";
