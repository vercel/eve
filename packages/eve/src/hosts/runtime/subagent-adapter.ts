import type { ChannelAdapter } from "#channel/adapter.js";
import { SUBAGENT_ADAPTER_KIND } from "#subagents/adapter-state.js";

const loadSubagentAdapter = async () =>
  (await import("#hosts/workflow/subagents/adapter.js")).SUBAGENT_ADAPTER;

export const subagentAdapter: ChannelAdapter = {
  kind: SUBAGENT_ADAPTER_KIND,
  async "interaction.opened"(event, ctx) {
    await (await loadSubagentAdapter())["interaction.opened"]?.(event, ctx);
  },
  async "interaction.settled"(event, ctx) {
    await (await loadSubagentAdapter())["interaction.settled"]?.(event, ctx);
  },
  async "response.admitted"(event, ctx) {
    await (await loadSubagentAdapter())["response.admitted"]?.(event, ctx);
  },
  async "response.settled"(event, ctx) {
    await (await loadSubagentAdapter())["response.settled"]?.(event, ctx);
  },
};
