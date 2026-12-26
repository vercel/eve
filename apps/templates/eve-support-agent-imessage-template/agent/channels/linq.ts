import { connectLinqCredentials } from "@vercel/connect/eve";
import { linqChannel } from "eve/channels/linq";

// LINQ_CONNECTOR is provisioned by the "Deploy with Vercel" button. To set it
// up yourself, run `pnpm dlx eve add channel/linq` or create a connector with
// `vercel connect create linq --triggers` and put its UID in LINQ_CONNECTOR.
export default linqChannel({
  credentials: connectLinqCredentials(process.env.LINQ_CONNECTOR ?? "linq/eve-support-agent"),
});
