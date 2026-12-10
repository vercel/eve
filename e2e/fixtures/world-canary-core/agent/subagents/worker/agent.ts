import { e2eSubagentConfig } from "@eve-e2e/config";
import { defineAgent } from "eve";

export default defineAgent({
  description: "Canary subagent with an approval-gated ship_release tool.",
  ...e2eSubagentConfig({
    mock(request) {
      const shipped = request.toolResults.find((r) => r.name === "ship_release");
      if (shipped !== undefined) {
        return `WORKER_SHIPPED:${JSON.stringify(shipped.output)}`;
      }
      return {
        toolCalls: [{ id: "ship-1", input: { release: "canary-v1" }, name: "ship_release" }],
      };
    },
  }),
});
