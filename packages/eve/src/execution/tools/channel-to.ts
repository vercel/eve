import {
  createCrossChannelToFn,
  toCrossChannelTargets,
  type CrossChannelToFn,
} from "#channel/cross-channel-receive.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import type { CreateRuntime } from "#execution/node-step.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";

export function createToolChannelTo(input: {
  readonly createRuntime: CreateRuntime;
  readonly delegated: boolean;
  readonly loadAgent: () => SessionAgent | Promise<SessionAgent>;
}): CrossChannelToFn {
  return (channel, target) => {
    if (input.delegated) {
      throw new Error(
        "ctx.to() isn't available in a delegated session (a subagent, a root copy, or a remote " +
          "agent call): a session it started would outlive the delegation and act for the caller. " +
          "Return the result to the caller, and send from a tool on the root agent.",
      );
    }
    return {
      async send(message, options) {
        const agent = await input.loadAgent();
        const targets =
          agent.crossChannelTargets ??
          (agent.compiled !== undefined
            ? toCrossChannelTargets(agent.compiled.graph.root.channels)
            : undefined);
        if (targets === undefined) {
          throw new Error(
            "ctx.to() reaches the channels of an agent compiled from files; an agent this process holds has none.",
          );
        }
        const runtime =
          agent.crossChannelRuntime ??
          (agent.compiled !== undefined
            ? input.createRuntime({
                compiledArtifactsSource: agent.compiled.compiledArtifactsSource,
              })
            : undefined);
        if (runtime === undefined) {
          throw new Error(
            "ctx.to() reaches the channels of an agent compiled from files; an agent this process holds has none.",
          );
        }
        const to = createCrossChannelToFn(runtime, targets);
        return await contextStorage.run(new ContextContainer(), () =>
          to(channel, target).send(message, options),
        );
      },
    };
  };
}
