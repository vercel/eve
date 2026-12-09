import { localDev, placeholderAuth, vercelOidc } from "#channels/auth.js";
import { eveChannel } from "#eve-channel/index.js";

export default function createDefaultEveChannel() {
  return eveChannel({ auth: [vercelOidc(), localDev(), placeholderAuth()] });
}
