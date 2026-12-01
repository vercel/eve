import { describe, expect, it } from "vitest";

import { Client } from "#client/client.js";
import { executeEval } from "#evals/runner/execute-eval.js";
import { equals, satisfies } from "#evals/expect/index.js";
import { createEvalTargetHandle } from "#evals/target.js";
import type { EveEvalContext } from "#evals/types.js";

const client = new Client({ baseUrl: "http://localhost" });
const target = createEvalTargetHandle({
  capabilities: { devRoutes: true },
  client,
  kind: "local",
  url: "http://localhost",
});

function run(test: (t: EveEvalContext) => void | Promise<void>, timeoutMs?: number) {
  return executeEval({
    client,
    target,
    timeoutMs,
    evaluation: { _tag: "EveEval", id: "eval", test },
  });
}

describe("executeEval", () => {
  it("passes when every recorded check holds", async () => {
    const result = await run((t) => {
      t.check(
        2,
        satisfies((value) => value === 2, "is two"),
      );
    });

    expect(result.verdict).toBe("passed");
    expect(result.error).toBeUndefined();
  });

  it("fails the eval when a gate check fails", async () => {
    const result = await run((t) => {
      t.check("a", equals("b"));
    });

    expect(result.verdict).toBe("failed");
  });

  it("marks execution errors as failed with the error recorded", async () => {
    const result = await run(() => {
      throw new Error("connection refused");
    });

    expect(result.verdict).toBe("failed");
    expect(result.error).toContain("connection refused");
  });

  it("aborts with the CLI timeout override instead of the longer eval timeout", async () => {
    const result = await executeEval({
      client,
      target,
      timeoutMs: 20,
      evaluation: {
        _tag: "EveEval",
        id: "slow",
        timeoutMs: 60_000,
        test: () => new Promise(() => {}),
      },
    });

    expect(result.verdict).toBe("failed");
    expect(result.error).toBeDefined();
  });
});
