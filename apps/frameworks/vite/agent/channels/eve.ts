import { localDev } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";

// `localDev()` admits loopback requests during local development and rejects
// unauthenticated production traffic by default. Add a production auth provider
// (Auth.js, Clerk, `vercelOidc()`, ...) before deploying publicly.
export default eveChannel({
  auth: [localDev()],
});
