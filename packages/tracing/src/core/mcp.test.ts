import { describe, expect, it } from "vitest";

import { mcpLifecycle } from "./mcp.js";

describe("mcpLifecycle", () => {
  it("keeps the recorded session id when a status-only update omits it", () => {
    const writes: Array<Record<string, unknown>> = [];
    const lifecycle = mcpLifecycle({
      error: () => {},
      recordInputs: false,
      recordOutputs: false,
      serializer: {
        inputMessages: () => undefined,
        instructions: () => undefined,
        json: (value) => JSON.stringify(value),
        outputMessages: () => undefined,
        text: (value) => value,
        toolDefinitions: () => undefined,
        toolResults: () => undefined,
      },
      write: (attributes) => writes.push({ ...attributes }),
    });

    lifecycle.update({ connectionName: "linear", method: "tools/call", sessionId: "session-1" });
    lifecycle.update({ statusCode: 200 });

    expect(writes.at(-1)).toEqual({ "rpc.response.status_code": 200 });
    expect(writes.filter((attributes) => attributes["mcp.session.id"] !== undefined)).toEqual([
      { "mcp.session.id": "session-1", "rpc.response.status_code": undefined },
    ]);
  });
});
