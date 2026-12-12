import { describe, expect, it, vi } from "vitest";

import { withSessionFastPaths } from "#sandbox/runtime/internal-shell.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { sandboxFileStore } from "#tools/sandbox-file-store.js";

describe("sandboxFileStore", () => {
  it("lists through a read-only internal command so the session keeps its cached sandbox refs", async () => {
    const { session } = mockSandbox();
    const runFast = vi.fn(async () => ({ exitCode: 0, stderr: "", stdout: "" }));
    const sandbox = withSessionFastPaths(session, { runFast });

    const saved = await sandboxFileStore({ directory: "/tmp/saved", label: "files" }).list(sandbox);

    expect(saved).toEqual([]);
    expect(runFast).toHaveBeenCalledTimes(1);
    expect(runFast).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true }));
  });
});
