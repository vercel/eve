import { lstat } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";

import { expect, it, vi } from "vitest";

import { createJustBashSandboxProvider } from "#execution/sandbox/bindings/just-bash.js";
import { copyDirectoryAtomically } from "#execution/sandbox/bindings/local-provider-utils.js";
import type { SandboxSessionContext } from "#public/sandbox/provider.js";

vi.mock("node:fs/promises", () => {
  let nextDirectory = 0;
  return {
    chmod: vi.fn(),
    lstat: vi.fn(),
    mkdir: vi.fn(),
    mkdtemp: async (prefix: string) => `${prefix}${++nextDirectory}`,
  };
});

vi.mock("#execution/sandbox/bindings/just-bash-runtime.js", () => ({
  createBashSandbox: vi.fn(),
  importJustBashModule: vi.fn(),
}));

vi.mock("#execution/sandbox/bindings/local-provider-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/sandbox/bindings/local-provider-utils.js")>()),
  copyDirectoryAtomically: vi.fn(),
  pathExists: async (path: string) => basename(dirname(path)) === "templates",
}));

it("shares one replacement fallback root when concurrent starts find the cached root missing", async () => {
  const provider = createJustBashSandboxProvider();
  const storagePath = resolve("read-only-storage");
  vi.mocked(copyDirectoryAtomically).mockImplementation(async (_source, target) => {
    if (target.startsWith(`${storagePath}${sep}`)) {
      throw Object.assign(new Error("Read-only storage"), { code: "EROFS" });
    }
  });

  const start = (id: string) => {
    const context: SandboxSessionContext = {
      kind: "session",
      resolveProjectPath: resolve,
      session: { auth: { current: null, initiator: null }, id, turn: { id: "turn", sequence: 0 } },
      storagePath,
    };
    return provider.start(context, undefined, { templateKey: "template" });
  };
  const rootOf = ({ state }: Awaited<ReturnType<typeof start>>) =>
    dirname(dirname(dirname(state.rootPath)));
  const missing = Object.assign(new Error("Directory missing"), { code: "ENOENT" });
  vi.mocked(lstat).mockRejectedValue(missing);
  const staleRoot = rootOf(await start("first-session"));

  const checked = Promise.withResolvers<void>();
  vi.mocked(lstat).mockImplementation(async (path) => {
    if (path === staleRoot) await checked.promise;
    throw missing;
  });

  const replacements = Promise.all([start("second-session"), start("third-session")]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  checked.resolve();
  const [first, second] = await replacements;

  expect(rootOf(first)).not.toBe(staleRoot);
  expect(rootOf(first)).toBe(rootOf(second));
});
