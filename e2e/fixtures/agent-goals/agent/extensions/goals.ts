import { tmpdir } from "node:os";
import { join } from "node:path";
import goals from "@eve/goals";
import { createLocalGoalsHost } from "@eve/goals/host";

const dir = join(tmpdir(), "eve-e2e-agent-goals");
const baseHost = createLocalGoalsHost({ dir });
const host =
  process.env.EVE_E2E_MODEL === "mock"
    ? {
        ...baseHost,
        enforcement: {
          ...baseHost.enforcement,
          readUsage(event: unknown, ctx: { readonly session: unknown }, eventId?: string) {
            const parsed = baseHost.enforcement.readUsage(event, ctx, eventId);
            return parsed?.unmetered ? null : parsed;
          },
        },
      }
    : baseHost;

export default goals({ host });
