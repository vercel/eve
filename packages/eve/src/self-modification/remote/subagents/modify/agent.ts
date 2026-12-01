import { steered } from "eve/tools/approval";

import { hasGitHubCredential } from "../../../credentials.js";
import { isDeployedRuntime } from "../../../mode.js";
import { defineModifyAgent } from "../../../modify-agent.js";
import {
  followUpDelegation,
  namedInstallationDelegation,
  persistenceDelegation,
  renderDescription,
  repairDelegation,
  sourceDelegation,
} from "../../../subagent-guidance.js";
import { resolveDeployedSelfModificationConfig } from "../../config.js";
import selfModification from "../../extension.js";

const integrationDelegation =
  "Delegate requests to add integrations, channels, connections, or capabilities: the subagent searches the official eve registry and can install source changes into the draft proposal. Setup may require non-secret answers or an external action, and secret binding remains separate.";

const effectiveEdits =
  "Source edits do not affect the caller’s current turn. The subagent can publish only a draft pull request, and changes become effective only after review, merge, and redeployment.";

const description = renderDescription([
  "Delegate here immediately when the user asks to change this eve agent or its authored source.",
  sourceDelegation,
  persistenceDelegation,
  namedInstallationDelegation,
  integrationDelegation,
  followUpDelegation,
  repairDelegation,
  effectiveEdits,
]);

export default defineModifyAgent({
  approval: steered(),
  description,
  async activate(ctx) {
    if (!isDeployedRuntime()) return null;
    const bound = selfModification.config;
    const config = resolveDeployedSelfModificationConfig(bound);
    if (config.credentials.kind === "pat" && !hasGitHubCredential()) return null;
    const principal = ctx.session.auth.current;
    const authorized = await ctx.memo(["authorize", principal, ctx.turn?.id ?? null], async () => {
      try {
        return (await config.authorize({ channel: ctx.channel, principal })) === true;
      } catch {
        return false;
      }
    });
    if (!authorized) return null;
    return { explicitModel: bound.model, boundReasoning: bound.reasoning };
  },
});
