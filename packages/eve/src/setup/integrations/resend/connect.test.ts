import { describe, expect, it, vi } from "vitest";

import { createFakePrompter } from "#testing/fake-prompter.js";
import { provisionResendConnector } from "./connect.js";

const createdConnector = { id: "scl_resend", uid: "resend/agent" };

describe("Resend Connect provisioning", () => {
  it("registers an email.received webhook without exposing the API key in argv", async () => {
    const runVercelCaptureStdout = vi.fn(async (_argv: string[], _options: { stdin?: string }) => ({
      ok: true as const,
      stdout: JSON.stringify(createdConnector),
      stderr: "",
    }));
    const runVercel = vi.fn(async () => true);

    await expect(
      provisionResendConnector({
        apiKey: "re_secret_key",
        log: createFakePrompter().prompter.log,
        project: { orgId: "team_123", projectId: "prj_123" },
        projectRoot: "/project",
        slug: "agent",
        deps: { runVercel, runVercelCaptureStdout },
      }),
    ).resolves.toEqual(createdConnector);

    const [argv, options] = runVercelCaptureStdout.mock.calls[0]!;
    expect(argv).toEqual(
      expect.arrayContaining(["resend", "--connection-method", "api-key", "--data", "@-"]),
    );
    const triggerInput = argv[argv.indexOf("--trigger-input") + 1];
    expect(argv[argv.indexOf("--trigger-input") - 1]).toBe("--triggers");
    expect(JSON.parse(triggerInput ?? "")).toEqual({
      verification: {},
      registration: { events: ["email.received"] },
    });
    expect(argv.join(" ")).not.toContain("re_secret_key");
    expect(JSON.parse(options.stdin ?? "")).toEqual({ values: [{ value: "re_secret_key" }] });
    expect(runVercel).toHaveBeenLastCalledWith(
      expect.arrayContaining(["attach", "resend/agent", "--trigger-path", "/eve/v1/resend"]),
      expect.anything(),
    );
  });
});
