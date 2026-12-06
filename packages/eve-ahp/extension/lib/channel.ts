import extension from "../extension.ts";
import { createAhpChannelInternal, type AhpChannel, type AhpChannelConfig } from "./create.ts";

/**
 * An eve channel that serves the Agent Host Protocol (AHP 1.1.0) over a
 * native `WS()` route. Registered from your agent's own files, it uses the
 * default agent identity; mount the `@eve/ahp` extension to configure it.
 */
export function ahpChannel(config: AhpChannelConfig = {}): AhpChannel {
  return createAhpChannelInternal(() => {
    try {
      return { ...extension.config, ...config };
    } catch {
      return config;
    }
  }).channel;
}

export type {
  AhpChannel,
  AhpChannelConfig,
  AhpChannelMetadata,
  AhpReceiveTarget,
} from "./create.ts";
export type {
  AhpAllowedPrincipalsInput,
  AhpAllowedPrincipalsPolicy,
  AhpPresenceEntry,
  AhpPrincipal,
  AhpPrincipalProfile,
  AhpUserState,
} from "./multiplayer.ts";
