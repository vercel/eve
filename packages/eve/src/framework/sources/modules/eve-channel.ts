import { localDev, placeholderAuth, vercelOidc } from "#channel/auth/definitions.js";
import { eveChannel } from "#eve-channel/index.js";

export default function createDefaultEveChannel() {
  return eveChannel({ auth: [vercelOidc(), localDev(), placeholderAuth()] });
}
