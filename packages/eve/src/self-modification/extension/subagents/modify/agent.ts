import type { AgentReasoningDefinition, AgentStaticModelDefinition } from "eve";

import { getLocalDevCapability } from "eve/local-dev";

import { resolveSelfModificationConfig, type SelfModificationConfig } from "../../../config.js";
import { isLocalDeveloper, isLocalSelfModificationEnabled } from "../../../mode.js";
import { defineModifyAgent } from "../../../modify-agent.js";
import {
  followUpDelegation,
  namedInstallationDelegation,
  persistenceDelegation,
  renderDescription,
  repairDelegation,
  sourceDelegation,
} from "../../../subagent-guidance.js";
import selfModification from "../../extension.js";

export interface SelfModificationAgentOptions {
  readonly config?: SelfModificationConfig;
  readonly model?: AgentStaticModelDefinition;
  readonly reasoning?: AgentReasoningDefinition;
}

const localIntegrationDelegation =
  "Delegate questions about which integrations, channels, connections, or capabilities are available to add: the subagent searches the eve registry and reports exact item addresses instead of guessing them.";

const localTraceDelegation =
  "Delegate requests to investigate, diagnose, or optimize the agent's behavior from local traces to this subagent: it can inspect the invoking session's trace and make persistent source changes when warranted.";

const localEffectiveEdits =
  "Source edits do not affect the caller’s current turn. After this subagent reports changes, do not invoke edited tools or attempt runtime verification until a new user turn.";

const description = renderDescription([
  "Delegate here immediately when the user asks to change the self-modification subagent's model, reasoning, or configuration. Also delegate when the user asks to change this eve agent or its authored source.",
  sourceDelegation,
  persistenceDelegation,
  namedInstallationDelegation,
  localIntegrationDelegation,
  localTraceDelegation,
  followUpDelegation,
  repairDelegation,
  localEffectiveEdits,
]);

export function defineSelfModificationAgent(options: SelfModificationAgentOptions = {}) {
  return defineModifyAgent({
    description,
    activate(ctx) {
      const bound = selfModification.config;
      const config = resolveSelfModificationConfig(options.config ?? bound);
      if (
        !isLocalSelfModificationEnabled(config) ||
        getLocalDevCapability() === undefined ||
        !isLocalDeveloper(ctx.session.auth.current)
      ) {
        return null;
      }
      return {
        explicitModel: options.model ?? bound.model,
        explicitReasoning: options.reasoning,
        boundReasoning: bound.reasoning,
      };
    },
  });
}

export default defineSelfModificationAgent();
