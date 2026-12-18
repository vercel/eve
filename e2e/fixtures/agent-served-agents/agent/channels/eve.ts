import { e2eEvalDriverAccess } from "@eve-e2e/config";
import { localDev, placeholderAuth, vercelOidc } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";

export default eveChannel({
  auth: [vercelOidc(), localDev(), placeholderAuth()],
  sessionAccess: e2eEvalDriverAccess,
});
