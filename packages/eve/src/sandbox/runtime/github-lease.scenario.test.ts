import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { LEASE_LOCK_PATH } from "#extensions/git/extension/lib/sandbox-lease-lock.js";
import { withSessionGitHubLease } from "#extensions/git/extension/lib/session-lease-group.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { bindSandboxAbortSignal } from "./abort-bound-session.js";

const scratch = useTemporaryDirectories();

it("releases a GitHub lease when its only tool call is cancelled", async () => {
  const dir = await scratch("eve-git-cancel-");
  const controller = new AbortController();
  const { session } = mockSandbox({
    async run({ command, signal }) {
      signal?.throwIfAborted();
      const script = command.replaceAll(LEASE_LOCK_PATH, join(dir, "lease"));
      const result = await promisify(execFile)("sh", ["-c", script], { signal, timeout: 5000 });
      return { exitCode: 0, ...result };
    },
  });
  const sandbox = bindSandboxAbortSignal(session, controller.signal);
  const reason = new Error("cancelled by workflow");
  await expect(
    withSessionGitHubLease({
      sandbox,
      sessionId: "cancelled",
      owner: "first",
      rules: {},
      cleanupPaths: [],
      abortSignal: controller.signal,
      broker: async () => {},
      run: async () => {
        expect(await readdir(dir)).toEqual(["lease"]);
        controller.abort(reason);
        return sandbox.run({ command: "true" });
      },
    }),
  ).rejects.toBe(reason);
  expect(await readdir(dir)).toEqual([]);
});
