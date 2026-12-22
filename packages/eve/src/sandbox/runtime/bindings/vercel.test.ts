import { cacheRefBytes, readCachedRefBytes } from "#attachments/sandbox-ref-cache.js";
import { createConnectionSession } from "#sandbox/runtime/session.js";
import { executeWriteFileOnSandbox } from "#sandbox/runtime/write-file.js";
import { bindSandboxAbortSignal } from "#sandbox/runtime/abort-bound-session.js";
import {
  runInternalCommand,
  spawnBoundedCommand,
  writeCanonicalFiles,
  writeCanonicalTextFile,
} from "#sandbox/runtime/internal-shell.js";
import {
  sandboxConnectionDisposal,
  sandboxConnectionPooling,
} from "#sandbox/runtime/connection-disposal.js";
import { ensureSandboxAccess } from "#runtime/sandbox/ensure.js";
import { shutdownActiveSandboxConnections } from "#sandbox/runtime/active-connections.js";
import { defineSandbox } from "#definitions/authoring/sandbox.js";
import { Readable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SandboxSessionGoneError } from "#shared/sandbox-session-gone-error.js";
import { SandboxTemplateNotProvisionedError } from "#shared/sandbox-template-error.js";
import {
  VERCEL_EVE_GIT_SANDBOX_IMAGE,
  VERCEL_EVE_SANDBOX_IMAGE,
} from "#sandbox/runtime/bindings/eve-image.js";
import {
  createVercelSandbox as createVercelImplementation,
  type VercelSandboxPreparedArtifact,
  type VercelSandboxSessionState,
} from "#sandbox/runtime/bindings/vercel.js";
import { createSandboxEnvironmentHarness } from "#testing/sandbox/sandbox-provider-harness.js";
import { RetryableError } from "#public/workflow/index.js";
import { defineSandboxProvider } from "#public/sandbox/provider.js";
import type { VercelSandboxSession } from "#public/sandbox/vercel.js";
import type { VercelSandboxRuntimeOptions } from "#sandbox/contracts/vercel-sandbox.js";
import { VercelSandbox } from "#sandbox/providers/vercel.js";
import { getSandboxEnvironmentRuntime } from "#context/sandbox-environment.js";
import { DefaultSandbox } from "#sandbox/providers/default.js";

vi.mock("#runtime/sandbox/prepared-artifacts.js", () => ({
  loadSandboxPreparedArtifact: vi.fn(async () => ({ snapshotId: "prepared-snapshot" })),
}));

vi.mock("@vercel/oidc", () => ({
  getVercelOidcToken: vi.fn(async () => {
    throw new Error("No ambient Vercel OIDC token in unit tests.");
  }),
}));

const sdk = vi.hoisted(() => ({
  module: undefined as { Sandbox: object; Snapshot: object } | undefined,
}));
vi.mock("@vercel/sandbox", () => ({
  get Sandbox() {
    return sdk.module?.Sandbox;
  },
  get Snapshot() {
    return sdk.module?.Snapshot;
  },
}));

vi.mock("#sandbox/runtime/bindings/eve-image.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  VERCEL_EVE_SANDBOX_IMAGE: "vcr.vercel.com/vercel/eve/base:golden",
}));

function createMockCommandResult() {
  return {
    exitCode: 0,
    stderr: vi.fn().mockResolvedValue(""),
    stdout: vi.fn().mockResolvedValue(""),
  };
}

function createMockDetachedCommand(
  logs: ReadonlyArray<{ readonly data: string; readonly stream: "stderr" | "stdout" }> = [],
) {
  return {
    closeStdin: vi.fn().mockResolvedValue(undefined),
    kill: vi.fn().mockResolvedValue(undefined),
    logs() {
      return (async function* () {
        yield* logs;
      })();
    },
    wait: vi.fn().mockResolvedValue({ exitCode: 0 }),
    writeStdin: vi.fn().mockResolvedValue(undefined),
  };
}

function createMockStreamingCommand(
  input: {
    readonly exitCode?: number;
    readonly finished?: Promise<{ readonly exitCode: number }>;
    readonly kill?: () => Promise<void>;
    readonly logs?: ReadonlyArray<{ readonly data: string; readonly stream: "stderr" | "stdout" }>;
  } = {},
) {
  const kill: () => Promise<void> = input.kill ?? vi.fn(async () => undefined);
  return async (options: {
    readonly onStart?: (command: { kill(): Promise<void> }) => void;
    readonly stderr?: { write(chunk: string): boolean };
    readonly stdout?: { write(chunk: string): boolean };
  }) => {
    options.onStart?.({ kill });
    let stdoutText = "";
    let stderrText = "";
    for (const entry of input.logs ?? []) {
      if (entry.stream === "stdout") {
        stdoutText += entry.data;
        options.stdout?.write(entry.data);
      } else {
        stderrText += entry.data;
        options.stderr?.write(entry.data);
      }
    }
    const done =
      input.finished === undefined ? { exitCode: input.exitCode ?? 0 } : await input.finished;
    return {
      exitCode: done.exitCode,
      kill,
      stderr: vi.fn().mockResolvedValue(stderrText),
      stdout: vi.fn().mockResolvedValue(stdoutText),
    };
  };
}

function createMockSandbox(input: {
  name: string;
  snapshotId?: string;
  sourceSnapshotId?: string;
  status?: string;
  tags?: Record<string, string>;
}) {
  const files = new Map<string, Buffer>();
  const session = {
    createdAt: new Date(),
    startedAt: new Date(),
    status: input.status ?? "running",
    timeout: 30 * 60_000,
    extendTimeout: vi.fn(
      async (duration: number, _options?: { signal?: AbortSignal }): Promise<void> => {
        session.timeout += duration;
      },
    ),
  };
  let tags = input.tags;
  const sandbox = {
    currentSnapshotId: input.snapshotId ?? "",
    currentSession: () => session,
    timeout: 30 * 60_000,
    delete: vi.fn().mockResolvedValue(undefined),
    fs: {
      rm: vi.fn().mockResolvedValue(undefined),
      unlink: vi.fn().mockResolvedValue(undefined),
    },
    name: input.name,
    sourceSnapshotId: input.sourceSnapshotId,
    readFile: vi.fn(async (file: { path: string }): Promise<object | null> => {
      const content = files.get(file.path);
      return content === undefined ? null : Readable.from([content]);
    }),
    runCommand: vi
      .fn()
      .mockImplementation(async (command: { args?: readonly string[]; cmd: string }) =>
        command.cmd === "realpath"
          ? {
              ...createMockCommandResult(),
              stdout: vi.fn().mockResolvedValue(
                (command.args ?? [])
                  .slice(3)
                  .map((path) => `${path}\0`)
                  .join(""),
              ),
            }
          : createMockCommandResult(),
      ),
    snapshot: vi.fn(async () => {
      sandbox.currentSnapshotId = `${input.name}-snapshot`;
      return { snapshotId: sandbox.currentSnapshotId };
    }),
    status: input.status ?? "running",
    stop: vi.fn().mockResolvedValue(undefined),
    get tags() {
      return tags;
    },
    update: vi.fn().mockImplementation(async (params: { tags?: Record<string, string> }) => {
      if (params.tags !== undefined) {
        tags = params.tags;
      }
    }),
    updateNetworkPolicy: vi.fn().mockResolvedValue(undefined),
    writeFiles: vi.fn(
      async (nextFiles: ReadonlyArray<{ readonly content: Uint8Array; readonly path: string }>) => {
        for (const file of nextFiles) {
          files.set(file.path, Buffer.from(file.content));
        }
      },
    ),
  };
  return sandbox;
}

function createSandboxesInOrder(...sandboxes: ReadonlyArray<ReturnType<typeof createMockSandbox>>) {
  const queue = [...sandboxes];
  return vi.fn(async (options: MockCreateOptions) =>
    TEMPLATE_POINTER_NAME.test(options.name)
      ? createMockSandbox({ ...mockFromCreateOptions(options), status: "stopped" })
      : queue.shift(),
  );
}

interface MockCreateOptions {
  name: string;
  source?: { snapshotId?: string; type: string };
  tags?: Record<string, string>;
}

function mockFromCreateOptions(options: MockCreateOptions) {
  return {
    name: options.name,
    sourceSnapshotId: options.source?.type === "snapshot" ? options.source.snapshotId : undefined,
    tags: options.tags,
  };
}

const TEMPLATE_POINTER_NAME = /^eve-sbx-tpl-vercel-[0-9a-f]{32}$/u;

function createFakeVercelProvider(...presets: ReadonlyArray<ReturnType<typeof createMockSandbox>>) {
  const sandboxes = new Map<string, ReturnType<typeof createMockSandbox>>();
  const snapshots = new Set<string>();
  const queue = [...presets];
  const missing = () => Object.assign(new Error("Not found"), { response: { status: 404 } });
  function add(sandbox: ReturnType<typeof createMockSandbox>) {
    const name = sandbox.name;
    sandboxes.set(name, sandbox);
    sandbox.delete.mockImplementation(async () => {
      if (!sandboxes.delete(name)) throw missing();
    });
    sandbox.stop.mockImplementation(async () => {
      if (sandboxes.get(name) !== sandbox) throw missing();
    });
    sandbox.snapshot.mockImplementation(async () => {
      snapshots.add(`${name}-snapshot`);
      return { snapshotId: `${name}-snapshot` };
    });
    return sandbox;
  }
  const sandboxModule = {
    Sandbox: {
      create: vi.fn(async (options: MockCreateOptions) => {
        if (sandboxes.has(options.name)) {
          throw Object.assign(
            new Error(`A sandbox with the name '${options.name}' already exists for this project.`),
            { response: { status: 400 } },
          );
        }
        const preset = TEMPLATE_POINTER_NAME.test(options.name) ? undefined : queue.shift();
        const sandbox = preset ?? createMockSandbox(mockFromCreateOptions(options));
        sandbox.name = options.name;
        return add(sandbox);
      }),
      get: vi.fn(async (options: { name: string }) => sandboxes.get(options.name) ?? null),
    },
    Snapshot: {
      get: vi.fn(async (options: { snapshotId: string }) => {
        if (!snapshots.has(options.snapshotId)) throw missing();
        return { snapshotId: options.snapshotId, status: "created" };
      }),
    },
  };
  function seedTemplate(name: string, sandbox: ReturnType<typeof createMockSandbox>) {
    sandbox.name = name;
    add(sandbox);
  }
  const pointer = () =>
    [...sandboxes.values()].find((sandbox) => TEMPLATE_POINTER_NAME.test(sandbox.name));
  return { pointer, sandboxModule, sandboxes, seedTemplate, snapshots };
}

async function templateKeyOf(build: (module: object) => Promise<unknown>): Promise<string> {
  const fake = createFakeVercelProvider();
  await build(fake.sandboxModule);
  const name = fake.pointer()?.name;
  if (name === undefined) throw new Error("build published no template");
  return name;
}

type VercelTestInput = NonNullable<Parameters<typeof createVercelImplementation>[0]> & {
  readonly prepare?: (sandbox: VercelSandboxSession) => Promise<void> | void;
};

function vercelHarness(
  { prepare, ...input }: VercelTestInput = {},
  options: VercelSandboxRuntimeOptions = {},
  harnessOptions: { readonly preparedArtifact?: () => VercelSandboxPreparedArtifact } = {},
) {
  const provider = defineSandboxProvider({
    name: "vercel",
    environment: () => createVercelImplementation(input),
  });
  return createSandboxEnvironmentHarness<
    VercelSandboxRuntimeOptions,
    VercelSandboxPreparedArtifact,
    VercelSandboxSessionState,
    VercelSandboxSession
  >(provider.environment(prepare === undefined ? {} : { prepare }), options, harnessOptions);
}

function createVercelSandbox(input: VercelTestInput = {}) {
  return vercelHarness({ prepare: async () => {}, ...input });
}

function createTestVercelSandbox(input: VercelTestInput = {}) {
  return createVercelSandbox({
    ...input,
    createSandbox: async ({ createOptions, sandboxModule }) =>
      await sandboxModule.Sandbox.create(createOptions),
  });
}

async function createTestVercelSession() {
  const templateSandbox = createMockSandbox({ name: "template" });
  const sessionSandbox = createMockSandbox({ name: "session" });
  const sandboxModule = {
    Sandbox: {
      create: createSandboxesInOrder(templateSandbox, sessionSandbox),
      get: vi.fn().mockResolvedValue(null),
    },
  };
  const provider = createTestVercelSandbox({
    loadSandboxModule: async () => sandboxModule as never,
  });

  await provider.prepare({
    appRoot: "/tmp/test-app-root",
  });
  const handle = await provider.openSession({
    appRoot: "/tmp/test-app-root",
    sandboxName: "session-key",
  });

  return { handle, sessionSandbox };
}

async function consumeWebStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const result = await reader.read();
    if (result.done) {
      return Buffer.concat(chunks).toString("utf8");
    }
    chunks.push(result.value);
  }
}

beforeEach(() => {
  vi.stubEnv("VERCEL_OIDC_TOKEN", undefined);
  vi.stubEnv("VERCEL_ORG_ID", undefined);
  vi.stubEnv("VERCEL_PROJECT_ID", undefined);
  vi.stubEnv("VERCEL_TEAM_ID", undefined);
  vi.stubEnv("VERCEL_TOKEN", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("createVercelSandbox", () => {
  const snapshotNotFound = () =>
    Object.assign(new Error("Cannot resume sandbox: no snapshot available."), {
      json: { error: { code: "snapshot_not_found" } },
      response: { status: 410 },
    });

  it("creates a session from the prepared snapshot artifact without looking up the template sandbox", async () => {
    const sessionSandbox = createMockSandbox({ name: "session-key" });
    const sandboxModule = {
      Sandbox: {
        create: vi.fn().mockResolvedValue(sessionSandbox),
        get: vi.fn().mockResolvedValue(null),
      },
    };
    const provider = createTestVercelSandbox({
      loadSandboxModule: async () => sandboxModule as never,
    });

    await provider.openSession({
      appRoot: "/tmp/test-app-root",
      prepared: { snapshotId: "prepared-snapshot" },
      sandboxName: "session-key",
    });

    expect(sandboxModule.Sandbox.get).not.toHaveBeenCalled();
    expect(sandboxModule.Sandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: expect.stringMatching(/^eve-sbx-vercel-/u),
        source: { snapshotId: "prepared-snapshot", type: "snapshot" },
      }),
    );
    expect(sessionSandbox.runCommand).not.toHaveBeenCalled();
  });

  it("runs no base setup for a prepared snapshot of the eve-git image", async () => {
    const sessionSandbox = createMockSandbox({ name: "session-key" });
    const provider = createTestVercelSandbox({
      createOptions: { image: VERCEL_EVE_GIT_SANDBOX_IMAGE },
      loadSandboxModule: async () =>
        ({
          Sandbox: {
            create: vi.fn().mockResolvedValue(sessionSandbox),
            get: vi.fn().mockResolvedValue(null),
          },
        }) as never,
    });

    await provider.openSession({
      appRoot: "/tmp/test-app-root",
      prepared: { snapshotId: "prepared-snapshot" },
      sandboxName: "session-key",
    });

    expect(sessionSandbox.runCommand).not.toHaveBeenCalled();
  });

  it("creates sandboxes with Vercel API credentials from the environment", async () => {
    vi.stubEnv("VERCEL_TEAM_ID", "team_env");
    vi.stubEnv("VERCEL_PROJECT_ID", "prj_env");
    vi.stubEnv("VERCEL_TOKEN", "token_env");
    const sandboxModule = {
      Sandbox: {
        create: createSandboxesInOrder(
          createMockSandbox({ name: "template" }),
          createMockSandbox({ name: "session" }),
        ),
        get: vi.fn().mockResolvedValue(null),
      },
    };
    const provider = createVercelSandbox({
      loadSandboxModule: async () => sandboxModule as never,
    });

    await provider.prepare({ appRoot: "/tmp/test-app-root" });
    await provider.openSession({
      appRoot: "/tmp/test-app-root",
      prepared: { snapshotId: "prepared-snapshot" },
      sandboxName: "session-key",
    });

    const credentials = { projectId: "prj_env", teamId: "team_env", token: "token_env" };
    expect(sandboxModule.Sandbox.create.mock.calls.map(([options]) => options)).toEqual([
      expect.objectContaining({ ...credentials, image: VERCEL_EVE_SANDBOX_IMAGE }),
      expect.objectContaining({
        ...credentials,
        source: expect.objectContaining({ type: "snapshot" }),
      }),
      expect.objectContaining({
        ...credentials,
        source: expect.objectContaining({ type: "snapshot" }),
      }),
    ]);
  });

  it("reuses template identity until authored source or resources change", async () => {
    async function prepareName(input: {
      createOptions?: VercelTestInput["createOptions"];
      resourcesKey?: string;
      sourceRevision: string;
    }) {
      const create = vi.fn(async (options: { name: string }) =>
        createMockSandbox({ name: options.name }),
      );
      const provider = createTestVercelSandbox({
        createOptions: input.createOptions,
        loadSandboxModule: async () =>
          ({ Sandbox: { create, get: vi.fn().mockResolvedValue(null) } }) as never,
      });
      await provider.prepare({ appRoot: "/tmp/test-app-root", ...input });
      return create.mock.calls.find(([options]) => TEMPLATE_POINTER_NAME.test(options.name))?.[0]
        .name;
    }

    const first = await prepareName({ sourceRevision: "revision-a" });
    const unchanged = await prepareName({ sourceRevision: "revision-a" });
    const changedSource = await prepareName({ sourceRevision: "revision-b" });
    const changedResources = await prepareName({
      resourcesKey: "resources-b",
      sourceRevision: "revision-a",
    });
    const explicitImage = await prepareName({
      createOptions: { image: "registry.example/eve:custom" },
      sourceRevision: "revision-a",
    });

    expect(unchanged).toBe(first);
    expect(changedSource).not.toBe(first);
    expect(changedResources).not.toBe(first);
    expect(explicitImage).not.toBe(first);
  });

  it("reports a create option the template key cannot hash as a Vercel preparation failure", async () => {
    const provider = createTestVercelSandbox({
      createOptions: { resources: new Map() } as never,
      loadSandboxModule: async () => createFakeVercelProvider().sandboxModule as never,
    });

    await expect(provider.prepare({ appRoot: "/tmp/test-app-root" })).rejects.toThrow(
      /^Failed to prepare Vercel sandbox snapshot: ctx\.templateKey\(\) accepts only JSON values/,
    );
  });

  it("uses an author-supplied image for fresh Vercel sandboxes", async () => {
    const templateSandbox = createMockSandbox({ name: "template-key" });
    const sandboxModule = {
      Sandbox: {
        create: createSandboxesInOrder(templateSandbox),
        get: vi.fn().mockResolvedValueOnce(null),
      },
    };

    const provider = createVercelSandbox({
      createOptions: { image: "registry.example/eve-python:1.0.0" } as never,
      loadSandboxModule: async () => sandboxModule as never,
    });

    await provider.prepare({
      appRoot: "/tmp/test-app-root",
    });

    expect(sandboxModule.Sandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({ image: "registry.example/eve-python:1.0.0" }),
    );
  });

  it("forwards double-underscore create fields through Sandbox.create", async () => {
    const templateSandbox = createMockSandbox({ name: "template-key" });
    const sandboxModule = {
      Sandbox: {
        create: createSandboxesInOrder(templateSandbox),
        get: vi.fn().mockResolvedValueOnce(null),
      },
    };

    const provider = createVercelSandbox({
      createOptions: { __experimentalFlag: "enabled" } as never,
      loadSandboxModule: async () => sandboxModule as never,
    });

    await provider.prepare({
      appRoot: "/tmp/test-app-root",
    });

    expect(sandboxModule.Sandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        __experimentalFlag: "enabled",
        image: VERCEL_EVE_SANDBOX_IMAGE,
      }),
    );
  });

  it("includes Vercel SDK error response bodies in provider errors", async () => {
    const sandboxModule = {
      Sandbox: {
        create: vi.fn(),
        get: vi.fn().mockRejectedValue(
          Object.assign(new Error("Status code 400 is not ok"), {
            json: {
              error: {
                code: "bad_request",
                message: "The sandbox request is invalid.",
              },
            },
          }),
        ),
      },
    };

    const provider = createTestVercelSandbox({
      loadSandboxModule: async () => sandboxModule as never,
    });

    await expect(
      provider.prepare({
        appRoot: "/tmp/test-app-root",
      }),
    ).rejects.toThrow(/The sandbox request is invalid/);
  });

  it("resolves symlinked destinations before writing files", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    vi.mocked(sessionSandbox.runCommand).mockResolvedValueOnce({
      ...createMockCommandResult(),
      stdout: vi.fn().mockResolvedValue("/workspace/repository/agent/instructions.md\0"),
    });

    await handle.sandbox.writeTextFile({
      content: "updated instructions\n",
      path: "/source/instructions.md",
    });

    expect(sessionSandbox.runCommand).toHaveBeenLastCalledWith({
      args: ["-m", "-z", "--", "/source/instructions.md"],
      cmd: "realpath",
      signal: undefined,
    });
    expect(sessionSandbox.writeFiles).toHaveBeenLastCalledWith(
      [
        {
          content: Buffer.from("updated instructions\n"),
          path: "/workspace/repository/agent/instructions.md",
        },
      ],
      { signal: undefined },
    );
  });

  it("writes a batch of files with one realpath call and one upload", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    vi.mocked(sessionSandbox.runCommand).mockClear();

    await handle.sandbox.writeFiles({
      files: [
        { content: Buffer.from("A"), path: "/home/agent/.agents/skills/policy/a.md" },
        { content: Buffer.from("B"), path: "skills/policy/b notes.md " },
      ],
    });

    expect(sessionSandbox.runCommand).toHaveBeenCalledOnce();
    expect(sessionSandbox.runCommand).toHaveBeenCalledWith({
      args: [
        "-m",
        "-z",
        "--",
        "/home/agent/.agents/skills/policy/a.md",
        "/workspace/skills/policy/b notes.md ",
      ],
      cmd: "realpath",
      signal: undefined,
    });
    expect(sessionSandbox.writeFiles).toHaveBeenLastCalledWith(
      [
        { content: Buffer.from("A"), path: "/home/agent/.agents/skills/policy/a.md" },
        { content: Buffer.from("B"), path: "/workspace/skills/policy/b notes.md " },
      ],
      { signal: undefined },
    );
  });

  it("skips realpath when writing already-canonical paths via writeCanonicalTextFile and writeCanonicalFiles", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    vi.mocked(sessionSandbox.runCommand).mockClear();

    const controller = new AbortController();
    const bound = bindSandboxAbortSignal(handle.sandbox, controller.signal);

    await writeCanonicalTextFile(bound, {
      content: "hello\n",
      path: "/workspace/src/app.ts",
    });

    expect(sessionSandbox.runCommand).not.toHaveBeenCalled();
    expect(sessionSandbox.writeFiles).toHaveBeenLastCalledWith(
      [{ content: Buffer.from("hello\n"), path: "/workspace/src/app.ts" }],
      { signal: expect.any(AbortSignal) },
    );

    await writeCanonicalTextFile(bound, {
      content: "café",
      encoding: "latin1",
      path: "/workspace/src/latin1.txt",
    });

    expect(sessionSandbox.runCommand).not.toHaveBeenCalled();
    expect(sessionSandbox.writeFiles).toHaveBeenLastCalledWith(
      [{ content: Buffer.from("café", "latin1"), path: "/workspace/src/latin1.txt" }],
      { signal: expect.any(AbortSignal) },
    );

    await writeCanonicalFiles(bound, {
      files: [{ content: Buffer.from("fallback"), path: "/workspace/../etc/escape" }],
    });

    expect(sessionSandbox.runCommand).toHaveBeenCalledOnce();
    expect(sessionSandbox.runCommand).toHaveBeenCalledWith({
      args: ["-m", "-z", "--", "/etc/escape"],
      cmd: "realpath",
      signal: expect.any(AbortSignal),
    });
  });

  it("folds write_file existence and realpath checks into one probe on Vercel sandboxes", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    vi.mocked(sessionSandbox.runCommand).mockClear();

    vi.mocked(sessionSandbox.runCommand).mockResolvedValueOnce({
      ...createMockCommandResult(),
      stdout: vi.fn().mockResolvedValue("1\0/workspace/repository/agent/instructions.md\0"),
    });
    const written = await executeWriteFileOnSandbox(handle.sandbox, {
      content: "hello\n",
      filePath: "/source/instructions.md",
    });

    expect(written).toEqual({ existed: true, path: "/source/instructions.md" });
    expect(sessionSandbox.runCommand).toHaveBeenCalledOnce();
    expect(sessionSandbox.writeFiles).toHaveBeenLastCalledWith(
      [
        {
          content: Buffer.from("hello\n"),
          path: "/workspace/repository/agent/instructions.md",
        },
      ],
      { signal: undefined },
    );

    vi.mocked(sessionSandbox.runCommand).mockClear();
    vi.mocked(sessionSandbox.runCommand).mockResolvedValueOnce({
      ...createMockCommandResult(),
      stdout: vi.fn().mockResolvedValue("0\0"),
    });
    const fallback = await executeWriteFileOnSandbox(handle.sandbox, {
      content: "new\n",
      filePath: "new.txt",
    });

    expect(fallback).toEqual({ existed: false, path: "/workspace/new.txt" });
    expect(sessionSandbox.runCommand).toHaveBeenCalledTimes(2);
    expect(sessionSandbox.runCommand).toHaveBeenLastCalledWith({
      args: ["-m", "-z", "--", "/workspace/new.txt"],
      cmd: "realpath",
      signal: undefined,
    });
  });

  it("evicts cached refs for both the symlink path and the canonical path on write_file", async () => {
    const scope = "canonical-symlink-eviction-scope";
    const symlinkRef = {
      mediaType: "text/plain",
      path: "/source/instructions.md",
      size: 5,
    };
    const canonicalRef = {
      mediaType: "text/plain",
      path: "/workspace/repository/agent/instructions.md",
      size: 5,
    };
    cacheRefBytes(scope, undefined, symlinkRef, Buffer.from("stale"));
    cacheRefBytes(scope, undefined, canonicalRef, Buffer.from("stale"));

    const connection = {
      readFile: vi.fn().mockResolvedValue(null),
      removePath: vi.fn().mockResolvedValue(undefined),
      spawn: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
      writeFiles: vi.fn().mockResolvedValue(undefined),
    };
    const { withConnectionFastPaths } = await import("#sandbox/runtime/internal-shell.js");
    const writeCanonical = vi.fn().mockResolvedValue(undefined);
    withConnectionFastPaths(connection, {
      runFast: vi.fn().mockResolvedValue({
        exitCode: 0,
        stderr: "",
        stdout: "1\0/workspace/repository/agent/instructions.md\0",
      }),
      writeCanonicalFiles: writeCanonical,
    });
    const session = createConnectionSession(connection, scope);

    await executeWriteFileOnSandbox(session, {
      content: "fresh",
      filePath: "/source/instructions.md",
    });

    expect(writeCanonical).toHaveBeenCalledOnce();
    expect(readCachedRefBytes(scope, undefined, symlinkRef)).toBeUndefined();
    expect(readCachedRefBytes(scope, undefined, canonicalRef)).toBeUndefined();
  });

  it("keeps plain test -e probe, requested-path write, and alias cache eviction without a canonical writer", async () => {
    const scope = "sbx_plain_fallback";
    const requestedRef = {
      kind: "sandbox" as const,
      mediaType: "text/markdown",
      path: "/source/new.md",
      size: 1,
    };
    cacheRefBytes(scope, undefined, requestedRef, new Uint8Array([1]));

    const runFast = vi.fn().mockResolvedValue({
      exitCode: 1,
      stderr: "",
      stdout: "",
    });
    const writeFiles = vi.fn().mockResolvedValue(undefined);
    const connection = {
      delete: vi.fn().mockResolvedValue(undefined),
      readFile: vi.fn().mockResolvedValue(null),
      removePath: vi.fn().mockResolvedValue(undefined),
      spawn: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
      writeFiles,
    };
    const { withConnectionFastPaths } = await import("#sandbox/runtime/internal-shell.js");
    withConnectionFastPaths(connection, { runFast });
    const session = createConnectionSession(connection, scope);

    const result = await executeWriteFileOnSandbox(session, {
      content: "fresh",
      filePath: "/source/new.md",
    });

    expect(result).toEqual({ existed: false, path: "/source/new.md" });
    expect(runFast).toHaveBeenCalledWith(
      expect.objectContaining({ command: "test -e '/source/new.md'" }),
    );
    expect(writeFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        files: [{ content: Buffer.from("fresh", "utf-8"), path: "/source/new.md" }],
      }),
    );
    expect(readCachedRefBytes(scope, undefined, requestedRef)).toBeUndefined();
  });

  it("splits the realpath arguments of a large batch across calls and still uploads once", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    vi.mocked(sessionSandbox.runCommand).mockReset();
    vi.mocked(sessionSandbox.runCommand).mockImplementation(
      async (command: { args?: readonly string[] }) => ({
        ...createMockCommandResult(),
        stdout: vi.fn().mockResolvedValue(
          (command.args ?? [])
            .slice(3)
            .map((path) => `/real${path}\0`)
            .join(""),
        ),
      }),
    );
    const paths = Array.from(
      { length: 2_000 },
      (_, index) => `/workspace/${"nested/".repeat(12)}file-${index}.txt`,
    );

    await handle.sandbox.writeFiles({
      files: paths.map((path) => ({ content: Buffer.from(path), path })),
    });

    const calls = vi
      .mocked(sessionSandbox.runCommand)
      .mock.calls.map(([command]) => (command as { args: string[] }).args);
    expect(calls.length).toBeGreaterThan(1);
    for (const args of calls) {
      expect(args.slice(0, 3)).toEqual(["-m", "-z", "--"]);
      expect(Buffer.byteLength(args.join(" "))).toBeLessThan(100 * 1024);
    }
    expect(calls.flatMap((args) => args.slice(3))).toEqual(paths);
    expect(sessionSandbox.writeFiles).toHaveBeenCalledOnce();
    expect(sessionSandbox.writeFiles).toHaveBeenLastCalledWith(
      paths.map((path) => ({ content: Buffer.from(path), path: `/real${path}` })),
      { signal: undefined },
    );
  });

  it("resolves and writes all seed paths to the sandbox filesystem in one batch", async () => {
    const templateSandbox = createMockSandbox({ name: "template" });
    const sessionSandbox = createMockSandbox({ name: "session" });
    const runCommand = templateSandbox.runCommand.getMockImplementation()!;
    vi.mocked(templateSandbox.runCommand).mockImplementation(
      async (options: { readonly args?: readonly string[]; cmd: string; detached?: boolean }) =>
        options.cmd === "bash" && options.args?.includes("--noprofile")
          ? {
              ...createMockCommandResult(),
              stdout: vi.fn().mockResolvedValue("/home/vercel-sandbox\n"),
            }
          : await runCommand(options),
    );
    const { sandboxModule } = createFakeVercelProvider(templateSandbox, sessionSandbox);

    const provider = createTestVercelSandbox({
      loadSandboxModule: async () => sandboxModule as never,
    });

    await provider.prepare({
      appRoot: "/tmp/test-app-root",
      skills: [{ content: "model skill body", relativePath: "research/SKILL.md" }],
      workspace: [
        { content: "skill body", relativePath: "skills/weather/SKILL.md" },
        { content: Buffer.from([0, 1, 2, 3]), relativePath: "assets/fixture.bin" },
      ],
    });

    await provider.prepare({
      appRoot: "/tmp/test-app-root",
    });

    await provider.openSession({
      appRoot: "/tmp/test-app-root",
      sandboxName: "session-key",
    });

    expect(templateSandbox.writeFiles).toHaveBeenCalledTimes(1);

    const files = vi.mocked(templateSandbox.writeFiles).mock.calls[0]?.[0];
    expect(files?.map((file) => file.path)).toEqual([
      "/workspace/skills/weather/SKILL.md",
      "/workspace/assets/fixture.bin",
      "/home/vercel-sandbox/.agents/skills/research/SKILL.md",
    ]);
    expect(files?.[0]?.content).toEqual(Buffer.from("skill body"));
    expect(files?.[1]?.content).toEqual(Buffer.from([0, 1, 2, 3]));
    expect(files?.[2]?.content).toEqual(Buffer.from("model skill body"));
  });

  it("removes paths through the sandbox filesystem API", async () => {
    const templateSandbox = createMockSandbox({ name: "template" });
    const sessionSandbox = createMockSandbox({ name: "session" });
    const sandboxModule = {
      Sandbox: {
        create: createSandboxesInOrder(templateSandbox, sessionSandbox),
        get: vi.fn().mockResolvedValue(null),
      },
    };

    const provider = createTestVercelSandbox({
      loadSandboxModule: async () => sandboxModule as never,
    });

    await provider.prepare({
      appRoot: "/tmp/test-app-root",
    });
    const handle = await provider.openSession({
      appRoot: "/tmp/test-app-root",
      sandboxName: "session-key",
    });
    vi.mocked(sessionSandbox.runCommand).mockClear();

    await handle.sandbox.removePath({ force: true, path: "skills/tenant", recursive: true });

    expect(sessionSandbox.fs.rm).toHaveBeenCalledWith("/workspace/skills/tenant", {
      force: true,
      recursive: true,
      signal: undefined,
    });
    expect(sessionSandbox.runCommand).not.toHaveBeenCalled();
  });

  it("applies a 30-minute default timeout to Sandbox.create", async () => {
    const templateSandbox = createMockSandbox({ name: "template" });
    const sessionSandbox = createMockSandbox({ name: "session" });
    const create = createSandboxesInOrder(templateSandbox, sessionSandbox);
    const sandboxModule = {
      Sandbox: {
        create,
        get: vi.fn().mockResolvedValue(null),
      },
    };

    const provider = createTestVercelSandbox({
      loadSandboxModule: async () => sandboxModule as never,
    });

    await provider.prepare({
      appRoot: "/tmp/test-app-root",
    });

    await provider.openSession({
      appRoot: "/tmp/test-app-root",
      sandboxName: "session-key",
    });

    expect(create).toHaveBeenCalledTimes(3);
    const [templateArgs, , sessionArgs] = create.mock.calls;
    expect(templateArgs?.[0]).toMatchObject({ timeout: 30 * 60 * 1_000 });
    expect(sessionArgs?.[0]).toMatchObject({ timeout: 30 * 60 * 1_000 });
  });

  it("mounts a Drive read-write by name, passes Drive references through, and checks the overlaid base runtime", async () => {
    class Drive {
      readonly drive = { id: "drv_team" };
      get name() {
        return "team-drive";
      }
    }
    const sessionSandbox = createMockSandbox({ name: "session" });
    const create = vi.fn().mockResolvedValue(sessionSandbox);
    const provider = vercelHarness(
      {
        loadSandboxModule: async () =>
          ({ Sandbox: { create, get: vi.fn().mockResolvedValue(null) } }) as never,
      },
      {
        mounts: {
          "/data": new Drive(),
          "/shared": { drive: "shared-drive", mode: "snapshot" },
        },
      },
    );
    await provider.openSession({
      appRoot: "/tmp/test-app-root",
      prepared: { snapshotId: "prepared-snapshot" },
      sandboxName: "session-key",
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        mounts: {
          "/data": { drive: "team-drive", mode: "read-write" },
          "/shared": { drive: "shared-drive", mode: "snapshot" },
        },
      }),
    );
    expect(sessionSandbox.runCommand).not.toHaveBeenCalled();

    for (const shadowPath of [
      "/",
      "/workspace",
      "//workspace",
      "/workspace/.",
      "/workspace/sub",
      "/data/../workspace",
      "/dev",
      "/proc",
      "/etc",
      "/etc/ssl",
      "/usr",
      "/bin",
      "/bin/sh",
      "/sbin",
      "/usr/sbin",
      "/usr/local/bin",
      "/usr/local/sbin",
      "/home/vercel-sandbox/.local/bin",
      "/lib",
      "/lib64",
      "/usr/lib",
      "/usr/lib64",
      "/usr/lib/x86_64-linux-gnu",
      "",
      ".",
      "workspace",
      "../workspace",
    ]) {
      const shadowedSandbox = createMockSandbox({ name: "shadowed" });
      const shadowedProvider = vercelHarness(
        {
          loadSandboxModule: async () =>
            ({
              Sandbox: {
                create: vi.fn().mockResolvedValue(shadowedSandbox),
                get: vi.fn().mockResolvedValue(null),
              },
            }) as never,
        },
        { mounts: { [shadowPath]: { drive: "workspace-drive", mode: "read-write" } } },
      );
      await shadowedProvider.openSession({
        appRoot: "/tmp/test-app-root",
        prepared: { snapshotId: "prepared-snapshot" },
        sandboxName: "shadowed-key",
      });
      expect(
        shadowedSandbox.runCommand,
        `expected base setup for ${JSON.stringify(shadowPath)}`,
      ).toHaveBeenCalledTimes(1);
    }
  });

  it("falls back to an existing sandbox and updates tags when preferCreate fails with conflict, 410, or 429, and rethrows when none exists", async () => {
    for (const failure of [
      Object.assign(new Error("already exists"), { response: { status: 409 } }),
      Object.assign(new Error("Snapshot not found"), { response: { status: 410 } }),
      Object.assign(new Error("Rate limit exceeded"), { response: { status: 429 } }),
    ]) {
      const existing = createMockSandbox({ name: "existing-session" });
      const get = vi.fn().mockResolvedValue(existing);
      const create = vi.fn().mockRejectedValue(failure);
      const provider = createTestVercelSandbox({
        createOptions: { tags: { env: "prod" } },
        loadSandboxModule: async () => ({ Sandbox: { create, get } }) as never,
      });

      const opened = await provider.openSession({
        appRoot: "/tmp/test-app-root",
        prepared: { snapshotId: "prepared-snapshot" },
        sandboxName: "existing-key",
      });

      expect(opened.sandbox.name).toBe("existing-session");
      expect(create).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledTimes(1);
      expect(existing.runCommand).toHaveBeenCalledTimes(1);
      expect(existing.update).toHaveBeenCalledWith(
        expect.objectContaining({
          tags: expect.objectContaining({ env: "prod" }),
        }),
      );
    }

    const conflict = Object.assign(new Error("already exists"), { response: { status: 409 } });
    for (const get of [
      vi.fn().mockResolvedValue(null),
      vi.fn().mockRejectedValue(new Error("fallback get network failure")),
    ]) {
      const provider = createTestVercelSandbox({
        loadSandboxModule: async () =>
          ({
            Sandbox: {
              create: vi.fn().mockRejectedValue(conflict),
              get,
            },
          }) as never,
      });
      await expect(
        provider.openSession({
          appRoot: "/tmp/test-app-root",
          prepared: { snapshotId: "prepared-snapshot" },
          sandboxName: "missing-winner",
        }),
      ).rejects.toThrow("already exists");
    }
  });

  describe("identity recorded by earlier releases", () => {
    const appRoot = "/tmp/test-app-root";

    it("names session sandboxes and records their state as before", async () => {
      const fake = createFakeVercelProvider();
      const provider = createTestVercelSandbox({
        loadSandboxModule: async () => fake.sandboxModule as never,
      });

      const states = [];
      for (const sessionId of ["session_golden", "tool_session_golden"]) {
        const { state } = await provider.start({
          appRoot,
          prepared: { snapshotId: "snap_golden" },
          sandboxName: sessionId,
        });
        states.push(state);
      }

      expect(states).toEqual([
        { sandboxName: "eve-sbx-vercel-e87bbba07bceb2ae5b77ad771b299317", version: 3 },
        { sandboxName: "eve-sbx-vercel-05f9b7e93088c2627297d73f2e7e04cb", version: 3 },
      ]);
      expect(getSandboxEnvironmentRuntime(VercelSandbox.environment())).toMatchObject({
        providerName: "vercel",
        stateProtocolVersion: 1,
      });
    });

    it("records DefaultSandbox's Vercel artifact and state as before", async () => {
      vi.stubEnv("VERCEL", "1");
      vi.stubEnv("VERCEL_PROJECT_ID", "prj_golden");
      vi.stubEnv("VERCEL_TEAM_ID", "team_golden");
      vi.stubEnv("VERCEL_TOKEN", "token_golden");
      const fake = createFakeVercelProvider();
      sdk.module = fake.sandboxModule;
      const provider = createSandboxEnvironmentHarness(DefaultSandbox.environment());

      const artifact = await provider.prepare({ appRoot });
      const session = await provider.start({ appRoot, sandboxName: "session_golden" });
      const toolSession = await provider.start({ appRoot, sandboxName: "tool_session_golden" });

      expect(artifact).toEqual({ artifact: {}, provider: "vercel" });
      expect([session.state, toolSession.state]).toEqual([
        {
          provider: "vercel",
          state: { sandboxName: "eve-sbx-vercel-e87bbba07bceb2ae5b77ad771b299317", version: 3 },
          stateProtocolVersion: 1,
        },
        {
          provider: "vercel",
          state: { sandboxName: "eve-sbx-vercel-05f9b7e93088c2627297d73f2e7e04cb", version: 3 },
          stateProtocolVersion: 1,
        },
      ]);
      expect(fake.sandboxModule.Sandbox.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ snapshotExpiration: 24 * 60 * 60 * 1000 }),
      );
    });

    it("lets DefaultSandbox stop the Vercel sandbox it selected, from recorded state or from its prepared artifact", async () => {
      vi.stubEnv("VERCEL", "1");
      vi.stubEnv("VERCEL_PROJECT_ID", "prj_golden");
      vi.stubEnv("VERCEL_TEAM_ID", "team_golden");
      vi.stubEnv("VERCEL_TOKEN", "token_golden");
      const fake = createFakeVercelProvider();
      sdk.module = fake.sandboxModule;
      const provider = createSandboxEnvironmentHarness(DefaultSandbox.environment());
      await provider.prepare({ appRoot });
      const { state } = await provider.start({ appRoot, sandboxName: "session_golden" });
      const [sandbox] = fake.sandboxes.values();

      const { signal } = new AbortController();
      await provider.idleSession({ appRoot, sandboxName: "session_golden", signal, state });
      await provider.idleSession({ appRoot, sandboxName: "session_golden", signal, state: null });

      expect(sandbox?.stop).toHaveBeenCalledTimes(2);
      expect(sandbox?.stop).toHaveBeenNthCalledWith(1, { signal });
      expect(sandbox?.stop).toHaveBeenNthCalledWith(2, { signal });
      expect(fake.sandboxModule.Sandbox.create).toHaveBeenCalledOnce();
    });

    it("resumes state and a prepared snapshot recorded by an earlier release", async () => {
      const sandboxName = "eve-sbx-vercel-e87bbba07bceb2ae5b77ad771b299317";
      const fake = createFakeVercelProvider();
      fake.seedTemplate(sandboxName, createMockSandbox({ name: sandboxName, status: "stopped" }));
      const provider = createTestVercelSandbox({
        loadSandboxModule: async () => fake.sandboxModule as never,
      });
      const prepared = { snapshotId: "snap_previous_release" };

      const resumed = await provider.openSession({
        appRoot,
        existing: { sandboxName, version: 3 },
        prepared,
        sandboxName: "session_golden",
      });
      const started = await provider.start({ appRoot, prepared, sandboxName: "session_golden" });

      expect(resumed.sandbox.name).toBe(sandboxName);
      expect(started.state).toEqual({ sandboxName, version: 3 });
      expect(fake.sandboxes.size).toBe(1);
    });

    it("derives template keys from create options, image, resources, and source revision", async () => {
      const managedFiles = {
        resourcesKey: "resources-golden",
        skills: [{ content: "# Skill", relativePath: "golden/SKILL.md" }],
        workspace: [{ content: "notes", relativePath: "notes.md" }],
      };
      const keyFor = (input: {
        readonly createOptions?: VercelTestInput["createOptions"];
        readonly managedFiles?: typeof managedFiles;
        readonly sourceRevision?: string;
      }) =>
        templateKeyOf(async (sandboxModule) =>
          createTestVercelSandbox({
            createOptions: input.createOptions,
            loadSandboxModule: async () => sandboxModule as never,
            prepare: input.managedFiles === undefined ? async () => {} : undefined,
          }).prepare({
            appRoot,
            ...input.managedFiles,
            sourceRevision: input.sourceRevision ?? "revision-golden",
          }),
        );
      const options = {
        env: { GOLDEN: "1" },
        networkPolicy: "deny-all",
        resources: { vcpus: 4 },
        tags: { team: "golden" },
        timeout: 600_000,
      } as const;

      const keys = {
        defaults: await keyFor({}),
        managedFiles: await keyFor({ managedFiles }),
        image: await keyFor({ createOptions: { image: "registry.example/eve:golden" } }),
        source: await keyFor({
          createOptions: { source: { type: "git", url: "https://example.test/agent.git" } },
        }),
        options: await keyFor({ createOptions: options }),
        credentials: await keyFor({
          createOptions: { ...options, projectId: "prj_golden", teamId: "team_golden", token: "t" },
        }),
        sourceRevision: await keyFor({ sourceRevision: "revision-other" }),
      };

      expect(keys).toEqual({
        defaults: "eve-sbx-tpl-vercel-554ce4314fb7a0503d92d30c416064d8",
        managedFiles: "eve-sbx-tpl-vercel-d9abc1ab182ef14873f57fc00a0246c3",
        image: "eve-sbx-tpl-vercel-64eba2454d7a47c0c897d5e82b365f4f",
        source: "eve-sbx-tpl-vercel-11097efe04a48959d9420dd8ab306e12",
        options: "eve-sbx-tpl-vercel-61b688a6c98003848d40c5a13046c703",
        credentials: "eve-sbx-tpl-vercel-61b688a6c98003848d40c5a13046c703",
        sourceRevision: "eve-sbx-tpl-vercel-f638671cfec9d0a12db226863fa3ed9f",
      });
    });
  });

  describe("session identity and cleanup", () => {
    function session() {
      const fake = createFakeVercelProvider();
      const provider = createTestVercelSandbox({
        loadSandboxModule: async () => fake.sandboxModule as never,
      });
      const start = (
        input: { readonly networkPolicy?: "deny-all"; readonly snapshotId?: string } = {},
      ) =>
        provider.start({
          appRoot: "/tmp/test-app-root",
          options: input.networkPolicy === undefined ? {} : { networkPolicy: input.networkPolicy },
          prepared: { snapshotId: input.snapshotId ?? "snapshot-a" },
          sandboxName: "session-key",
        });
      const end = (state: { readonly sandboxName: string; readonly version: 3 } | null) =>
        provider.endSession({ appRoot: "/tmp/test-app-root", sandboxName: "session-key", state });
      const idle = (
        state: { readonly sandboxName: string; readonly version: 3 } | null,
        signal?: AbortSignal,
      ) =>
        provider.idleSession({
          appRoot: "/tmp/test-app-root",
          sandboxName: "session-key",
          signal,
          state,
        });
      return { end, fake, idle, start };
    }

    it("keeps one sandbox per session key across concurrent starts, open options, and deployments", async () => {
      const { fake, start } = session();

      const [first, second] = await Promise.all([start(), start()]);
      const later = await start({ networkPolicy: "deny-all", snapshotId: "snapshot-b" });

      expect(fake.sandboxes.size).toBe(1);
      expect(second.state).toEqual(first.state);
      expect(later.state).toEqual(first.state);
    });

    it("stops a running session sandbox on idle without resuming it, and leaves a stopped or missing one alone", async () => {
      const { fake, idle, start } = session();
      const { state } = await start();
      const sandbox = fake.sandboxes.get(state.sandboxName)!;

      const { signal } = new AbortController();
      await idle(state, signal);
      expect(sandbox.stop).toHaveBeenCalledExactlyOnceWith({ signal });
      expect(fake.sandboxModule.Sandbox.get).toHaveBeenLastCalledWith(
        expect.objectContaining({ name: state.sandboxName, resume: false, signal }),
      );

      sandbox.status = "stopped";
      await idle(null);
      expect(sandbox.stop).toHaveBeenCalledOnce();

      fake.sandboxes.clear();
      await expect(idle(null)).resolves.toBeUndefined();
      expect(fake.sandboxModule.Sandbox.create).toHaveBeenCalledOnce();
    });

    it("deletes the session's sandbox by key when no state was recorded, and succeeds once it is gone", async () => {
      const { end, fake, start } = session();
      await start();

      await end(null);
      expect(fake.sandboxes.size).toBe(0);
      await expect(end(null)).resolves.toBeUndefined();
    });

    it("returns raw stopped session usage from idle stop, connection.stop, resume, and session end", async () => {
      const { end, fake, idle, start } = session();
      const { connection, state } = await start();
      const sandbox = fake.sandboxes.get(state.sandboxName)!;
      const stoppedPayload = {
        activeCpuDurationMs: 180,
        duration: 7_500,
        id: "sbx_vercel_1",
        memory: 4096,
        networkTransfer: { egress: 300, ingress: 1200 },
        region: "fra1",
        status: "stopped" as const,
        vcpus: 2,
      };
      sandbox.stop.mockResolvedValue(stoppedPayload);

      const expected = {
        activeCpuMs: 180,
        durationMs: 7_500,
        memoryMb: 4096,
        networkEgressBytes: 300,
        networkIngressBytes: 1200,
        providerSessionId: "sbx_vercel_1",
        region: "fra1",
        vcpus: 2,
      };

      await expect(idle(state)).resolves.toEqual(expected);
      await expect(connection.stop()).resolves.toEqual(expected);

      sandbox.status = "stopped";
      sandbox.currentSession = vi.fn(() => ({
        activeCpuUsageMs: 180,
        duration: 7_500,
        memory: 4096,
        networkTransfer: { egress: 300, ingress: 1200 },
        region: "fra1",
        sessionId: "sbx_vercel_1",
        status: "stopped" as const,
        vcpus: 2,
      })) as never;
      const reported: unknown[] = [];
      const implementation = createVercelImplementation({
        createOptions: { projectId: "prj_1", teamId: "team_1", token: "tok_1" },
        loadSandboxModule: async () => fake.sandboxModule as never,
      });
      await implementation.resume(
        {
          kind: "session",
          reportStoppedUsage: (usage, reason) => reported.push({ reason, usage }),
          resolveProjectPath: (path) => path,
          session: {
            auth: { current: null, initiator: null },
            id: "session-key",
            turn: { id: "turn_1", sequence: 1 },
          },
          storagePath: "/tmp/test-app-root",
        },
        { snapshotId: "snapshot-a" },
        state,
      );
      expect(reported).toEqual([{ reason: undefined, usage: expected }]);

      await expect(end(state)).resolves.toEqual(expected);
    });

    it("does not poll Sandbox.get on explicit connection.stop or sandbox.delete, and polls boundedly before deleting at session end", async () => {
      const { fake, start } = session();
      const { connection, state } = await start();
      const sandbox = fake.sandboxes.get(state.sandboxName)!;
      sandbox.stop.mockResolvedValue({ id: "sbx_stopping", status: "stopping" });
      fake.sandboxModule.Sandbox.get.mockClear();

      await expect(connection.stop()).resolves.toBeUndefined();
      expect(fake.sandboxModule.Sandbox.get).not.toHaveBeenCalled();

      const implementation = createVercelImplementation({
        createOptions: { projectId: "prj_1", teamId: "team_1", token: "tok_1" },
        loadSandboxModule: async () => fake.sandboxModule as never,
      });
      const sessionContext = {
        kind: "session" as const,
        resolveProjectPath: (path: string) => path,
        session: {
          auth: { current: null, initiator: null },
          id: "session-key",
          turn: { id: "turn_1", sequence: 1 },
        },
        storagePath: "/tmp/test-app-root",
      };

      await expect(
        implementation.onSessionEnd(sessionContext, state, { reason: "deleted" }),
      ).resolves.toBeUndefined();
      expect(fake.sandboxModule.Sandbox.get).toHaveBeenCalledTimes(1);
      expect(sandbox.delete).toHaveBeenCalledTimes(1);

      vi.useFakeTimers();
      try {
        const runningAtEnd = createMockSandbox({ name: state.sandboxName, status: "running" });
        const finalStopped = createMockSandbox({ name: state.sandboxName, status: "stopped" });
        finalStopped.currentSession = vi.fn(() => ({
          activeCpuUsageMs: 210,
          duration: 8_200,
          memory: 4096,
          networkTransfer: { egress: 128, ingress: 512 },
          region: "iad1",
          sessionId: "sbx_final_run",
          status: "stopped" as const,
          vcpus: 2,
        })) as never;
        fake.seedTemplate(state.sandboxName, runningAtEnd);
        runningAtEnd.stop.mockResolvedValueOnce({ id: "sbx_final_run", status: "stopping" });
        let getCalls = 0;
        fake.sandboxModule.Sandbox.get.mockImplementation(async () => {
          getCalls += 1;
          if (getCalls === 1) return runningAtEnd;
          if (getCalls === 2) {
            return createMockSandbox({ name: state.sandboxName, status: "stopping" });
          }
          return finalStopped;
        });

        const endPromise = implementation.onSessionEnd(sessionContext, state, {
          reason: "completed",
        });
        await vi.advanceTimersByTimeAsync(2_000);
        await expect(endPromise).resolves.toEqual({
          activeCpuMs: 210,
          durationMs: 8_200,
          memoryMb: 4096,
          networkEgressBytes: 128,
          networkIngressBytes: 512,
          providerSessionId: "sbx_final_run",
          region: "iad1",
          vcpus: 2,
        });
        expect(getCalls).toBe(3);
        expect(runningAtEnd.delete).toHaveBeenCalledTimes(1);

        const stoppingAtEnd = createMockSandbox({ name: state.sandboxName, status: "stopping" });
        stoppingAtEnd.currentSession = vi.fn(() => ({
          sessionId: "sbx_prior_stopping",
          status: "stopping" as const,
        })) as never;
        const priorFinished = createMockSandbox({ name: state.sandboxName, status: "stopped" });
        priorFinished.currentSession = vi.fn(() => ({
          activeCpuUsageMs: 75,
          duration: 3_100,
          memory: 2048,
          region: "fra1",
          sessionId: "sbx_prior_stopping",
          status: "stopped" as const,
          vcpus: 1,
        })) as never;
        fake.seedTemplate(state.sandboxName, stoppingAtEnd);
        let priorGetCalls = 0;
        fake.sandboxModule.Sandbox.get.mockImplementation(async () => {
          priorGetCalls += 1;
          return priorGetCalls === 1 ? stoppingAtEnd : priorFinished;
        });

        const priorReported: unknown[] = [];
        const priorEndPromise = implementation.onSessionEnd(
          {
            ...sessionContext,
            reportStoppedUsage: (usage, reason) => priorReported.push({ reason, usage }),
          },
          state,
          { reason: "expired" },
        );
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(priorEndPromise).resolves.toBeUndefined();
        expect(priorGetCalls).toBe(2);
        expect(priorReported).toEqual([
          {
            reason: undefined,
            usage: {
              activeCpuMs: 75,
              durationMs: 3_100,
              memoryMb: 2048,
              providerSessionId: "sbx_prior_stopping",
              region: "fra1",
              vcpus: 1,
            },
          },
        ]);
        expect(stoppingAtEnd.delete).toHaveBeenCalledTimes(1);

        const stoppedWithoutMetrics = createMockSandbox({
          name: state.sandboxName,
          status: "stopped",
        });
        stoppedWithoutMetrics.currentSession = vi.fn(() => ({
          sessionId: "sbx_stopped_delayed_metrics",
          status: "stopped" as const,
        })) as never;
        const stoppedWithMetrics = createMockSandbox({
          name: state.sandboxName,
          status: "stopped",
        });
        stoppedWithMetrics.currentSession = vi.fn(() => ({
          activeCpuUsageMs: 88,
          duration: 2_900,
          memory: 2048,
          region: "iad1",
          sessionId: "sbx_stopped_delayed_metrics",
          status: "stopped" as const,
          vcpus: 1,
        })) as never;
        fake.seedTemplate(state.sandboxName, stoppedWithoutMetrics);
        let delayedGetCalls = 0;
        fake.sandboxModule.Sandbox.get.mockImplementation(async () => {
          delayedGetCalls += 1;
          return delayedGetCalls === 1 ? stoppedWithoutMetrics : stoppedWithMetrics;
        });

        const delayedReported: unknown[] = [];
        const delayedEndPromise = implementation.onSessionEnd(
          {
            ...sessionContext,
            reportStoppedUsage: (usage, reason) => delayedReported.push({ reason, usage }),
          },
          state,
          { reason: "completed" },
        );
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(delayedEndPromise).resolves.toBeUndefined();
        expect(delayedGetCalls).toBe(2);
        expect(delayedReported).toEqual([
          {
            reason: undefined,
            usage: {
              activeCpuMs: 88,
              durationMs: 2_900,
              memoryMb: 2048,
              providerSessionId: "sbx_stopped_delayed_metrics",
              region: "iad1",
              vcpus: 1,
            },
          },
        ]);
        expect(stoppedWithoutMetrics.delete).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("distinguishes already-stopped runs from live runs during onSessionEnd when reportStoppedUsage is supplied", async () => {
      const { fake, start } = session();
      const { state } = await start();
      const sandbox = fake.sandboxes.get(state.sandboxName)!;
      const implementation = createVercelImplementation({
        createOptions: { projectId: "prj_1", teamId: "team_1", token: "tok_1" },
        loadSandboxModule: async () => fake.sandboxModule as never,
      });

      const liveUsagePayload = {
        activeCpuDurationMs: 140,
        duration: 6_000,
        id: "sbx_live",
        memory: 2048,
        region: "iad1",
        status: "stopped" as const,
        vcpus: 1,
      };
      sandbox.status = "running";
      sandbox.stop.mockResolvedValueOnce(liveUsagePayload);
      const liveReported: unknown[] = [];
      const liveResult = await implementation.onSessionEnd(
        {
          kind: "session",
          reportStoppedUsage: (usage, reason) => liveReported.push({ reason, usage }),
          resolveProjectPath: (path) => path,
          session: {
            auth: { current: null, initiator: null },
            id: "session-key",
            turn: { id: "turn_1", sequence: 1 },
          },
          storagePath: "/tmp/test-app-root",
        },
        state,
        { reason: "completed" },
      );
      expect(liveResult).toEqual({
        activeCpuMs: 140,
        durationMs: 6_000,
        memoryMb: 2048,
        providerSessionId: "sbx_live",
        region: "iad1",
        vcpus: 1,
      });
      expect(liveReported).toEqual([]);

      const priorSandbox = createMockSandbox({ name: state.sandboxName, status: "stopped" });
      priorSandbox.currentSession = vi.fn(() => ({
        activeCpuUsageMs: 95,
        duration: 4_500,
        memory: 2048,
        region: "iad1",
        sessionId: "sbx_prior_stopped",
        status: "stopped" as const,
        vcpus: 1,
      })) as never;
      fake.seedTemplate(state.sandboxName, priorSandbox);
      const priorReported: unknown[] = [];
      const priorResult = await implementation.onSessionEnd(
        {
          kind: "session",
          reportStoppedUsage: (usage, reason) => priorReported.push({ reason, usage }),
          resolveProjectPath: (path) => path,
          session: {
            auth: { current: null, initiator: null },
            id: "session-key",
            turn: { id: "turn_2", sequence: 2 },
          },
          storagePath: "/tmp/test-app-root",
        },
        state,
        { reason: "completed" },
      );
      expect(priorResult).toBeUndefined();
      expect(priorReported).toEqual([
        {
          reason: undefined,
          usage: {
            activeCpuMs: 95,
            durationMs: 4_500,
            memoryMb: 2048,
            providerSessionId: "sbx_prior_stopped",
            region: "iad1",
            vcpus: 1,
          },
        },
      ]);
    });
  });

  describe("tool sessions", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const nameTaken = () =>
      Object.assign(new Error("A sandbox with the name already exists"), {
        response: { status: 400 },
      });

    function project(sandboxes: Map<string, ReturnType<typeof createMockSandbox>>) {
      const sandboxModule = {
        Sandbox: {
          create: vi.fn(async (options: { name: string }) => {
            if (sandboxes.has(options.name)) throw nameTaken();
            const created = createMockSandbox({ name: options.name });
            sandboxes.set(options.name, created);
            return created;
          }),
          get: vi.fn(async (options: { name: string }) => sandboxes.get(options.name) ?? null),
        },
      };
      const provider = createTestVercelSandbox({
        loadSandboxModule: async () => sandboxModule as never,
      });
      const open = async (sessionId = "tool_session_abc") =>
        await provider.openSession({
          appRoot: "/tmp/test-app-root",
          prepared: { snapshotId: "prepared-snapshot" },
          sandboxName: sessionId,
        });
      return { open, sandboxModule };
    }

    function expiredSandbox(
      sandboxes: Map<string, ReturnType<typeof createMockSandbox>>,
      name: string,
    ) {
      const sandbox = createMockSandbox({ name, status: "stopped" });
      sandbox.runCommand.mockRejectedValue(snapshotNotFound());
      sandbox.delete.mockImplementation(async () => {
        sandboxes.delete(name);
      });
      sandboxes.set(name, sandbox);
      return sandbox;
    }

    async function baseName() {
      const sandboxes = new Map<string, ReturnType<typeof createMockSandbox>>();
      await project(sandboxes).open();
      return [...sandboxes.keys()][0]!;
    }

    it("expires a tool session's snapshots a day after last use and keeps only the latest", async () => {
      const { open, sandboxModule } = project(new Map());
      await open();
      expect(sandboxModule.Sandbox.create).toHaveBeenCalledWith(
        expect.objectContaining({ keepLastSnapshots: { count: 1 }, snapshotExpiration: DAY_MS }),
      );
    });

    it("leaves a conversation session's snapshot retention to the author", async () => {
      const { open, sandboxModule } = project(new Map());
      await open("session-key");
      const params = sandboxModule.Sandbox.create.mock.calls[0]?.[0];
      expect(params).not.toHaveProperty("keepLastSnapshots");
      expect(params).not.toHaveProperty("snapshotExpiration");
    });

    it("resumes a stopped sandbox whose snapshot is still there, keeping it", async () => {
      const base = await baseName();
      const stopped = createMockSandbox({ name: base, status: "stopped" });
      const { open, sandboxModule } = project(new Map([[base, stopped]]));

      await open();

      expect(stopped.runCommand).toHaveBeenCalled();
      expect(stopped.delete).not.toHaveBeenCalled();
      expect(sandboxModule.Sandbox.create).not.toHaveBeenCalled();
    });

    it("starts a fresh sandbox under the same name once the snapshot expired", async () => {
      const base = await baseName();
      const sandboxes = new Map<string, ReturnType<typeof createMockSandbox>>();
      const expired = expiredSandbox(sandboxes, base);
      const { open, sandboxModule } = project(sandboxes);

      await open();

      expect(expired.delete).toHaveBeenCalledTimes(1);
      expect(sandboxModule.Sandbox.create).toHaveBeenCalledTimes(1);
      expect(sandboxModule.Sandbox.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: base,
          snapshotExpiration: DAY_MS,
          source: { snapshotId: "prepared-snapshot", type: "snapshot" },
        }),
      );
      expect(sandboxes.get(base)?.runCommand).not.toHaveBeenCalled();
    });

    it("adopts the fresh sandbox another instance made first after the same expiry", async () => {
      const base = await baseName();
      const sandboxes = new Map<string, ReturnType<typeof createMockSandbox>>();
      const expired = expiredSandbox(sandboxes, base);
      const { open, sandboxModule } = project(sandboxes);
      const theirs = createMockSandbox({ name: base });
      const get = sandboxModule.Sandbox.get.getMockImplementation()!;
      sandboxModule.Sandbox.get.mockImplementation(async (options) => {
        const found = await get(options);
        if (found === null && !sandboxes.has(base)) sandboxes.set(base, theirs);
        return found;
      });

      await open();

      expect(sandboxModule.Sandbox.create).toHaveBeenCalledTimes(1);
      await expect(sandboxModule.Sandbox.create.mock.results[0]!.value).rejects.toThrow(
        "already exists",
      );
      expect(expired.delete).toHaveBeenCalledTimes(1);
      expect(theirs.runCommand).toHaveBeenCalled();
      expect(theirs.delete).not.toHaveBeenCalled();
    });

    it("starts fresh when another instance already deleted the expired sandbox", async () => {
      const base = await baseName();
      const sandboxes = new Map<string, ReturnType<typeof createMockSandbox>>();
      expiredSandbox(sandboxes, base);
      const { open, sandboxModule } = project(sandboxes);
      const get = sandboxModule.Sandbox.get.getMockImplementation()!;
      sandboxModule.Sandbox.get.mockImplementationOnce(get).mockImplementationOnce(async () => {
        sandboxes.delete(base);
        throw Object.assign(new Error("Sandbox not found"), { response: { status: 404 } });
      });

      await open();

      expect(sandboxModule.Sandbox.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: base }),
      );
      expect(sandboxes.get(base)?.runCommand).not.toHaveBeenCalled();
    });

    it("surfaces any other 410 instead of replacing the sandbox", async () => {
      const base = await baseName();
      const gone = createMockSandbox({ name: base, status: "stopped" });
      gone.runCommand.mockRejectedValue(
        Object.assign(new Error("Session is gone"), { response: { status: 410 } }),
      );
      const { open, sandboxModule } = project(new Map([[base, gone]]));

      await expect(open()).rejects.toThrow();
      expect(sandboxModule.Sandbox.create).not.toHaveBeenCalled();
      expect(gone.delete).not.toHaveBeenCalled();
    });
  });

  describe("resuming recorded state", () => {
    const sandboxName = "eve-sbx-vercel-recorded";

    function resumeFailing(error: Error, sessionId: string) {
      const stopped = createMockSandbox({ name: sandboxName, status: "stopped" });
      stopped.runCommand.mockRejectedValue(error);
      const sandboxModule = { Sandbox: { create: vi.fn(), get: vi.fn(async () => stopped) } };
      const provider = createTestVercelSandbox({
        loadSandboxModule: async () => sandboxModule as never,
      });
      return provider.openSession({
        appRoot: "/tmp/test-app-root",
        existing: { sandboxName, version: 3 },
        prepared: { snapshotId: "prepared-snapshot" },
        sandboxName: sessionId,
      });
    }

    it("reports a session gone when its sandbox's snapshot expired", async () => {
      const error = await resumeFailing(snapshotNotFound(), "session_abc").catch((e: unknown) => e);
      expect(SandboxSessionGoneError.is(error)).toBe(true);
    });

    it("skips base-runtime setup when resuming a running prepared eve-base sandbox without shadowing mounts", async () => {
      for (const scenario of [
        { createOptions: {}, mounts: undefined },
        {
          createOptions: {},
          mounts: { "/data": { drive: "team-drive", mode: "read-write" } },
        },
        { createOptions: { image: VERCEL_EVE_GIT_SANDBOX_IMAGE }, mounts: undefined },
      ]) {
        const running = Object.assign(
          createMockSandbox({
            name: sandboxName,
            sourceSnapshotId: "prepared-snapshot",
            status: "running",
          }),
          { ...(scenario.mounts !== undefined && { mounts: scenario.mounts }) },
        );
        const sandboxModule = { Sandbox: { create: vi.fn(), get: vi.fn(async () => running) } };
        const provider = createTestVercelSandbox({
          createOptions: scenario.createOptions,
          loadSandboxModule: async () => sandboxModule as never,
        });

        await provider.openSession({
          appRoot: "/tmp/test-app-root",
          existing: { sandboxName, version: 3 },
          prepared: { snapshotId: "prepared-snapshot" },
          sandboxName: "session_running",
        });

        expect(running.runCommand).not.toHaveBeenCalled();
      }
    });

    it.each(["stopped", "pending", "stopping", "snapshotting"] as const)(
      "still runs base-runtime setup when resuming a %s sandbox",
      async (status) => {
        const sandbox = createMockSandbox({
          name: sandboxName,
          sourceSnapshotId: "prepared-snapshot",
          status,
        });
        const sandboxModule = { Sandbox: { create: vi.fn(), get: vi.fn(async () => sandbox) } };
        const provider = createTestVercelSandbox({
          loadSandboxModule: async () => sandboxModule as never,
        });

        await provider.openSession({
          appRoot: "/tmp/test-app-root",
          existing: { sandboxName, version: 3 },
          prepared: { snapshotId: "prepared-snapshot" },
          sandboxName: `session_${status}`,
        });

        expect(sandbox.runCommand).toHaveBeenCalledTimes(1);
      },
    );

    it("still runs base-runtime setup when resuming a running custom-image, custom-source, template-less, mismatched-snapshot, or shadowing-mount sandbox", async () => {
      for (const scenario of [
        {
          createOptions: { image: "custom/image:latest" },
          prepared: { snapshotId: "snap" },
          sourceSnapshotId: "snap",
        },
        {
          createOptions: { source: { type: "git" as const, url: "https://example.com/repo.git" } },
          prepared: { snapshotId: "snap" },
          sourceSnapshotId: "snap",
        },
        {
          createOptions: { source: { type: "snapshot" as const, snapshotId: "user-snap" } },
          prepared: { snapshotId: "snap" },
          sourceSnapshotId: "snap",
        },
        { createOptions: {}, prepared: {}, sourceSnapshotId: undefined },
        {
          createOptions: {},
          prepared: { snapshotId: "new-deploy-snap" },
          sourceSnapshotId: "earlier-deploy-snap",
        },
        {
          createOptions: { mounts: { "/workspace": { drive: "d", mode: "read-write" as const } } },
          prepared: { snapshotId: "snap" },
          sourceSnapshotId: "snap",
        },
        {
          createOptions: {},
          mounts: { "/": { drive: "d", mode: "read-write" } },
          prepared: { snapshotId: "snap" },
          sourceSnapshotId: "snap",
        },
        {
          createOptions: {},
          mounts: { "/dev": { drive: "d", mode: "read-write" } },
          prepared: { snapshotId: "snap" },
          sourceSnapshotId: "snap",
        },
        {
          createOptions: {},
          mounts: { "/data/../workspace": { drive: "d", mode: "read-write" } },
          prepared: { snapshotId: "snap" },
          sourceSnapshotId: "snap",
        },
      ]) {
        const running = Object.assign(
          createMockSandbox({
            name: sandboxName,
            sourceSnapshotId: scenario.sourceSnapshotId,
            status: "running",
          }),
          { ...(scenario.mounts !== undefined && { mounts: scenario.mounts }) },
        );
        const sandboxModule = { Sandbox: { create: vi.fn(), get: vi.fn(async () => running) } };
        const provider = createTestVercelSandbox({
          createOptions: scenario.createOptions,
          loadSandboxModule: async () => sandboxModule as never,
        });

        await provider.openSession({
          appRoot: "/tmp/test-app-root",
          existing: { sandboxName, version: 3 },
          prepared: scenario.prepared,
          sandboxName: "session_guarded",
        });

        expect(running.runCommand).toHaveBeenCalledTimes(1);
      }
    });

    it.each([
      ["a stopped sandbox", 410],
      ["an internal error", 500],
    ])("surfaces %s unchanged instead of reporting the session gone", async (_, status) => {
      const original = Object.assign(new Error("Cannot resume sandbox"), {
        response: { status },
      });
      const error = await resumeFailing(original, "session_abc").catch((e: unknown) => e);
      expect(error).toBe(original);
      expect(SandboxSessionGoneError.is(error)).toBe(false);
    });
  });

  describe("shared templates", () => {
    const buildWith =
      (prepare: () => Promise<void> | void = async () => {}) =>
      async (sandboxModule: object) =>
        await createTestVercelSandbox({
          loadSandboxModule: async () => sandboxModule as never,
          prepare,
        }).prepare({ appRoot: "/tmp/test-app-root" });

    const privateSandboxes = (fake: ReturnType<typeof createFakeVercelProvider>) =>
      fake.sandboxModule.Sandbox.create.mock.results
        .map((result) => result.value as Promise<ReturnType<typeof createMockSandbox>>)
        .filter((_, index) => {
          const name = fake.sandboxModule.Sandbox.create.mock.calls[index]?.[0].name ?? "";
          return !TEMPLATE_POINTER_NAME.test(name);
        });

    it("lets two builds that look the template up at once both succeed", async () => {
      const fake = createFakeVercelProvider();
      let lookups = 0;
      let releaseLookups!: () => void;
      const bothLookedUp = new Promise<void>((resolve) => {
        releaseLookups = resolve;
      });
      fake.sandboxModule.Sandbox.get.mockImplementation(async (options: { name: string }) => {
        const found = fake.sandboxes.get(options.name) ?? null;
        if (++lookups === 2) releaseLookups();
        await bothLookedUp;
        return found;
      });
      const build = buildWith();

      const results = await Promise.allSettled([
        build(fake.sandboxModule),
        build(fake.sandboxModule),
      ]);

      expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      for (const result of results) {
        if (result.status !== "fulfilled") continue;
        expect(fake.snapshots.has(result.value.snapshotId ?? "")).toBe(true);
      }
      for (const sandbox of await Promise.all(privateSandboxes(fake))) {
        expect(sandbox.snapshot).toHaveBeenCalledTimes(1);
      }
      expect([...fake.sandboxes.keys()]).toEqual([fake.pointer()?.name]);
    });

    it("never prepares one sandbox for two builds", async () => {
      const fake = createFakeVercelProvider();
      let finishFirst!: () => void;
      const firstFinished = new Promise<void>((resolve) => {
        finishFirst = resolve;
      });
      const prepare = vi
        .fn<() => Promise<void>>()
        .mockImplementationOnce(async () => await firstFinished)
        .mockResolvedValue(undefined);
      const build = buildWith(prepare);

      const first = build(fake.sandboxModule);
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
      const second = await build(fake.sandboxModule);
      finishFirst();
      const firstResult = await first;

      const [firstSandbox, secondSandbox] = await Promise.all(privateSandboxes(fake));
      expect(firstResult).toEqual({ snapshotId: `${firstSandbox?.name}-snapshot` });
      expect(second).toEqual({ snapshotId: `${secondSandbox?.name}-snapshot` });
      expect(firstSandbox?.snapshot).toHaveBeenCalledTimes(1);
      expect(secondSandbox?.snapshot).toHaveBeenCalledTimes(1);
      expect(fake.pointer()?.sourceSnapshotId).toBe(second.snapshotId);
    });

    it("reuses a published template without preparing again", async () => {
      const fake = createFakeVercelProvider();
      const prepare = vi.fn();
      const build = buildWith(prepare);

      const first = await build(fake.sandboxModule);
      const creates = fake.sandboxModule.Sandbox.create.mock.calls.length;
      const second = await build(fake.sandboxModule);

      expect(second).toEqual(first);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(fake.sandboxModule.Sandbox.create).toHaveBeenCalledTimes(creates);
    });

    it("leaves no template behind when preparation fails, so the next build prepares", async () => {
      const fake = createFakeVercelProvider();
      const prepare = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error("prepare failed"))
        .mockResolvedValue(undefined);
      const build = buildWith(prepare);

      await expect(build(fake.sandboxModule)).rejects.toThrow(/prepare failed/);
      expect(fake.sandboxes.size).toBe(0);

      const next = await build(fake.sandboxModule);
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(fake.pointer()?.sourceSnapshotId).toBe(next.snapshotId);
    });

    it("ignores the automatic snapshot of a template whose build was abandoned", async () => {
      const templateKey = await templateKeyOf(buildWith());
      const fake = createFakeVercelProvider();
      const abandoned = createMockSandbox({
        name: templateKey,
        snapshotId: "abandoned-auto-snapshot",
        status: "stopped",
      });
      fake.seedTemplate(templateKey, abandoned);
      fake.snapshots.add("abandoned-auto-snapshot");
      const prepare = vi.fn();

      const result = await buildWith(prepare)(fake.sandboxModule);

      expect(result.snapshotId).not.toBe("abandoned-auto-snapshot");
      expect(fake.snapshots.has(result.snapshotId ?? "")).toBe(true);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(abandoned.snapshot).not.toHaveBeenCalled();
      expect(fake.pointer()?.sourceSnapshotId).toBe(result.snapshotId);
    });

    it("lets two builds replace the same stale template without deleting each other's work", async () => {
      const templateKey = await templateKeyOf(buildWith());
      const fake = createFakeVercelProvider();
      fake.seedTemplate(
        templateKey,
        createMockSandbox({
          name: templateKey,
          sourceSnapshotId: "expired",
          status: "stopped",
        }),
      );
      let lookups = 0;
      let releaseLookups!: () => void;
      const bothLookedUp = new Promise<void>((resolve) => {
        releaseLookups = resolve;
      });
      fake.sandboxModule.Sandbox.get.mockImplementation(async (options: { name: string }) => {
        const found = fake.sandboxes.get(options.name) ?? null;
        if (++lookups === 2) releaseLookups();
        await bothLookedUp;
        return found;
      });
      const build = buildWith();

      const results = await Promise.all([build(fake.sandboxModule), build(fake.sandboxModule)]);

      const snapshotIds = results.map((result) => result.snapshotId ?? "");
      expect(new Set(snapshotIds).size).toBe(2);
      for (const snapshotId of snapshotIds) expect(fake.snapshots.has(snapshotId)).toBe(true);
      for (const sandbox of await Promise.all(privateSandboxes(fake))) {
        expect(sandbox.snapshot).toHaveBeenCalledTimes(1);
        expect(sandbox.delete).toHaveBeenCalledTimes(1);
      }
      expect(snapshotIds).toContain(fake.pointer()?.sourceSnapshotId);
    });

    it("keeps a build's snapshot when another build deletes its new pointer mid-publish", async () => {
      const templateKey = await templateKeyOf(buildWith());
      const fake = createFakeVercelProvider();
      const stale = createMockSandbox({
        name: templateKey,
        sourceSnapshotId: "expired",
        status: "stopped",
      });
      fake.seedTemplate(templateKey, stale);
      let lookups = 0;
      let releaseLookups!: () => void;
      const bothLookedUp = new Promise<void>((resolve) => {
        releaseLookups = resolve;
      });
      fake.sandboxModule.Sandbox.get.mockImplementation(async (options: { name: string }) => {
        const found = fake.sandboxes.get(options.name) ?? null;
        if (++lookups === 2) releaseLookups();
        await bothLookedUp;
        return found;
      });
      let pointerCreated!: () => void;
      const firstPointerCreated = new Promise<void>((resolve) => {
        pointerCreated = resolve;
      });
      let staleDeletedTwice!: () => void;
      const secondStaleDelete = new Promise<void>((resolve) => {
        staleDeletedTwice = resolve;
      });
      const deleteByName = stale.delete.getMockImplementation();
      stale.delete.mockImplementation(async () => {
        if (stale.delete.mock.calls.length === 1) return await deleteByName?.();
        await firstPointerCreated;
        await deleteByName?.();
        staleDeletedTwice();
      });
      const create = fake.sandboxModule.Sandbox.create.getMockImplementation();
      let pointers = 0;
      fake.sandboxModule.Sandbox.create.mockImplementation(async (options: MockCreateOptions) => {
        const sandbox = await create!(options);
        if (TEMPLATE_POINTER_NAME.test(options.name) && ++pointers === 1) {
          const stop = sandbox.stop.getMockImplementation();
          sandbox.stop.mockImplementation(async () => {
            pointerCreated();
            await secondStaleDelete;
            await stop?.();
          });
        }
        return sandbox;
      });
      const build = buildWith();

      const results = await Promise.allSettled([
        build(fake.sandboxModule),
        build(fake.sandboxModule),
      ]);

      expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      for (const result of results) {
        if (result.status !== "fulfilled") continue;
        expect(fake.snapshots.has(result.value.snapshotId ?? "")).toBe(true);
      }
      expect(pointers).toBe(2);
    });

    it("keeps the author's tags on the published template", async () => {
      const fake = createFakeVercelProvider();

      await createTestVercelSandbox({
        createOptions: { tags: { team: "x" } },
        loadSandboxModule: async () => fake.sandboxModule as never,
      }).prepare({ appRoot: "/tmp/test-app-root" });

      expect(fake.pointer()?.tags).toEqual({ team: "x" });
    });

    it("requests managed credentials for the template and sessions, not the template pointer", async () => {
      const fake = createFakeVercelProvider();
      const provider = createTestVercelSandbox({
        createOptions: { credentials: { npm: true } },
        loadSandboxModule: async () => fake.sandboxModule as never,
      });

      const prepared = await provider.prepare({ appRoot: "/tmp/test-app-root" });
      await provider.openSession({
        appRoot: "/tmp/test-app-root",
        prepared,
        sandboxName: "session-key",
      });

      const creates = fake.sandboxModule.Sandbox.create.mock.calls.map(([options]) => options);
      expect(
        creates.map((options) => ({
          pointer: TEMPLATE_POINTER_NAME.test(options.name),
          credentials: "credentials" in options ? options.credentials : undefined,
        })),
      ).toEqual([
        { pointer: false, credentials: { npm: true } },
        { pointer: true, credentials: undefined },
        { pointer: false, credentials: { npm: true } },
      ]);
    });

    it("lets open() withhold the environment's managed credentials from sessions", async () => {
      const fake = createFakeVercelProvider();
      const provider = createTestVercelSandbox({
        createOptions: { credentials: { npm: true } },
        loadSandboxModule: async () => fake.sandboxModule as never,
      });

      const prepared = await provider.prepare({ appRoot: "/tmp/test-app-root" });
      await provider.start({
        appRoot: "/tmp/test-app-root",
        prepared,
        sandboxName: "session-key",
        options: { credentials: {} },
      });

      const creates = fake.sandboxModule.Sandbox.create.mock.calls.map(([options]) => options);
      expect(creates.at(0)).toMatchObject({ credentials: { npm: true } });
      expect(creates.at(-1)).toMatchObject({ credentials: {} });
    });
  });

  it("forwards author source to template create as the base layer", async () => {
    const templateSandbox = createMockSandbox({
      name: "template",
      snapshotId: "author-snap",
    });
    const sessionSandbox = createMockSandbox({ name: "session" });
    const create = createSandboxesInOrder(templateSandbox, sessionSandbox);
    const sandboxModule = {
      Sandbox: {
        create,
        get: vi.fn().mockResolvedValue(null),
      },
    };

    const provider = createTestVercelSandbox({
      createOptions: { source: { snapshotId: "author-snap", type: "snapshot" } },
      loadSandboxModule: async () => sandboxModule as never,
    });

    await provider.prepare({
      appRoot: "/tmp/test-app-root",
    });

    await provider.openSession({
      appRoot: "/tmp/test-app-root",
      sandboxName: "session-key",
    });

    expect(create).toHaveBeenCalledTimes(3);
    const [templateArgs, , sessionArgs] = create.mock.calls;
    expect(templateArgs?.[0]).toMatchObject({
      source: { snapshotId: "author-snap", type: "snapshot" },
    });
    expect(templateSandbox.snapshot).toHaveBeenCalledTimes(1);
    expect(sessionArgs?.[0]).toMatchObject({
      source: { snapshotId: "template-snapshot", type: "snapshot" },
    });
  });

  it("captures a template only when preparation, managed files, or an authored source need one", async () => {
    const prepareWith = async (
      input: VercelTestInput,
      workspace: { content: string; relativePath: string }[] = [],
    ) => {
      const create = vi.fn(async (options: { name: string }) => createMockSandbox(options));
      const provider = vercelHarness(
        {
          ...input,
          createSandbox: async ({ createOptions }) => (await create(createOptions)) as never,
          loadSandboxModule: async () =>
            ({ Sandbox: { create, get: vi.fn().mockResolvedValue(null) } }) as never,
        },
        {},
      );
      return {
        artifact: await provider.prepare({ appRoot: "/tmp/test-app-root", workspace }),
        create,
      };
    };

    const empty = await prepareWith({ createOptions: { image: "example.test/agent:1" } });
    expect(empty.artifact).toEqual({});
    expect(empty.create).not.toHaveBeenCalled();

    const sourced = await prepareWith({
      createOptions: { source: { snapshotId: "author-snap", type: "snapshot" } },
    });
    const seeded = await prepareWith({}, [{ content: "notes", relativePath: "notes.md" }]);
    for (const { artifact } of [sourced, seeded]) {
      expect(artifact).toEqual({ snapshotId: expect.any(String) });
    }
  });

  it("gives prepare the build sandbox's name and network policy", async () => {
    const fake = createFakeVercelProvider();
    let name: string | undefined;
    await createTestVercelSandbox({
      loadSandboxModule: async () => fake.sandboxModule as never,
      prepare: async (sandbox) => {
        name = sandbox.name;
        await sandbox.setNetworkPolicy("deny-all");
      },
    }).prepare({ appRoot: "/tmp/test-app-root" });

    const build = (await fake.sandboxModule.Sandbox.create.mock.results[0]?.value) as ReturnType<
      typeof createMockSandbox
    >;
    expect(name).toBe(build.name);
    expect(name).toMatch(/^eve-sbx-tpl-vercel-[0-9a-f]{32}-[0-9a-f]{8}$/u);
    expect(build.update).toHaveBeenCalledWith({ networkPolicy: "deny-all" });
  });

  it("reports an unavailable prepared snapshot without mutating the build template", async () => {
    const snapshotExpiredError = Object.assign(
      new Error("Vercel sandbox create API returned 410"),
      { response: { status: 410 } },
    );
    const sandboxModule = {
      Sandbox: {
        create: vi.fn().mockRejectedValueOnce(snapshotExpiredError),
        get: vi.fn().mockResolvedValue(null),
      },
    };
    const provider = createTestVercelSandbox({
      loadSandboxModule: async () => sandboxModule as never,
    });

    await expect(
      provider.openSession({
        appRoot: "/tmp/test-app-root",
        prepared: { snapshotId: "expired-template-snapshot" },
        sandboxName: "session-key",
      }),
    ).rejects.toBeInstanceOf(SandboxTemplateNotProvisionedError);

    expect(sandboxModule.Sandbox.get).toHaveBeenCalledTimes(1);
    expect(sandboxModule.Sandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: expect.stringMatching(/^eve-sbx-vercel-/u),
        source: { snapshotId: "expired-template-snapshot", type: "snapshot" },
      }),
    );
  });

  it("stops the session sandbox on shutdown so no VM outlives the server", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();

    await handle.connection.stop();

    expect(sessionSandbox.stop).toHaveBeenCalledTimes(1);
  });

  it("stops authored compute and keeps the Vercel session handle usable", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    vi.mocked(sessionSandbox.runCommand).mockImplementation(createMockStreamingCommand() as never);
    vi.mocked(sessionSandbox.runCommand).mockClear();

    await handle.connection.stop();
    await handle.sandbox.run({ command: "printf resumed" });

    expect(sessionSandbox.stop).toHaveBeenCalledTimes(1);
    expect(sessionSandbox.runCommand).toHaveBeenCalledWith(
      expect.objectContaining({ args: ["-lc", "printf resumed"], cmd: "bash" }),
    );
  });

  it("stops a Vercel session again after it resumes", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    vi.mocked(sessionSandbox.runCommand).mockImplementation(createMockStreamingCommand() as never);

    await handle.connection.stop();
    await handle.sandbox.run({ command: "printf resumed" });
    await handle.connection.stop();

    expect(sessionSandbox.stop).toHaveBeenCalledTimes(2);
  });

  it("stops the sandbox and asks Vercel to delete orphan snapshots when deleting it", async () => {
    const fake = createFakeVercelProvider();
    const provider = createTestVercelSandbox({
      loadSandboxModule: async () => fake.sandboxModule as never,
    });
    const session = { appRoot: "/tmp/test-app-root", sandboxName: "session-key" };
    const handle = await provider.start({
      ...session,
      prepared: { snapshotId: "prepared-snapshot" },
    });
    const sandbox = fake.sandboxes.get(handle.sandbox.name)!;
    const abortSignal = new AbortController().signal;

    await expect(
      provider.endSession({
        ...session,
        signal: abortSignal,
        reason: "deleted",
        state: handle.state,
      }),
    ).resolves.toBeUndefined();

    expect(fake.sandboxModule.Sandbox.get).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: handle.sandbox.name, resume: false, signal: abortSignal }),
    );
    expect(sandbox.stop).toHaveBeenCalledTimes(1);
    expect(sandbox.delete).toHaveBeenCalledWith({
      deleteOrphanSnapshots: true,
      signal: abortSignal,
    });
    expect(sandbox.stop.mock.invocationCallOrder[0]).toBeLessThan(
      sandbox.delete.mock.invocationCallOrder[0]!,
    );
    expect(fake.sandboxes.size).toBe(0);
  });

  it("skips the stop call on shutdown when the sandbox is not running", async () => {
    const templateSandbox = createMockSandbox({ name: "template" });
    const sessionSandbox = createMockSandbox({ name: "session", status: "stopped" });
    const sandboxModule = {
      Sandbox: {
        create: createSandboxesInOrder(templateSandbox, sessionSandbox),
        get: vi.fn().mockResolvedValue(null),
      },
    };
    const provider = createTestVercelSandbox({
      loadSandboxModule: async () => sandboxModule as never,
    });
    await provider.prepare({
      appRoot: "/tmp/test-app-root",
    });
    const handle = await provider.openSession({
      appRoot: "/tmp/test-app-root",
      sandboxName: "session-key",
    });

    await handle.connection.stop();

    expect(sessionSandbox.stop).not.toHaveBeenCalled();
  });

  it("surfaces an authored session stop failure", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    sessionSandbox.stop.mockRejectedValueOnce(new Error("provider unreachable"));

    await expect(handle.connection.stop()).rejects.toThrow("provider unreachable");
  });

  it.each([
    ["open()", {}, { networkPolicy: "deny-all" as const }],
    ["the environment", { networkPolicy: "deny-all" as const }, {}],
  ])("creates a template-less sandbox with the policy from %s", async (_, environment, open) => {
    const sessionSandbox = createMockSandbox({ name: "session" });
    const create = vi.fn().mockResolvedValue(sessionSandbox);
    const provider = vercelHarness(
      {
        createOptions: environment,
        createSandbox: async ({ createOptions }) => {
          await create(createOptions);
          return sessionSandbox as never;
        },
        loadSandboxModule: async () =>
          ({ Sandbox: { create, get: vi.fn().mockResolvedValue(null) } }) as never,
      },
      open,
      { preparedArtifact: () => ({}) },
    );

    await provider.start({ appRoot: "/tmp/test-app-root", sandboxName: "session-key" });

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ networkPolicy: "deny-all" }));
    expect(sessionSandbox.update).not.toHaveBeenCalled();
  });

  it("keeps a template-less sandbox restricted when base setup fails and is retried", async () => {
    const sessionSandbox = createMockSandbox({ name: "session" });
    const failedSetup = { ...createMockCommandResult(), exitCode: 1 };
    sessionSandbox.runCommand.mockResolvedValueOnce(failedSetup).mockResolvedValueOnce(failedSetup);
    const fake = createFakeVercelProvider(sessionSandbox);
    const provider = vercelHarness(
      {
        createSandbox: async ({ createOptions, sandboxModule }) =>
          await sandboxModule.Sandbox.create(createOptions),
        loadSandboxModule: async () => fake.sandboxModule as never,
      },
      { networkPolicy: "deny-all" },
      { preparedArtifact: () => ({}) },
    );
    const open = () =>
      provider.start({ appRoot: "/tmp/test-app-root", sandboxName: "session-key" });
    await expect(open()).rejects.toThrow("Failed to initialize Vercel sandbox base runtime.");
    expect(fake.sandboxModule.Sandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({ networkPolicy: "deny-all" }),
    );
    expect(fake.sandboxes.get(sessionSandbox.name)).toBe(sessionSandbox);

    await open();

    expect(fake.sandboxes.size).toBe(1);
    expect(
      sessionSandbox.update.mock.calls.filter(([update]) => "networkPolicy" in update),
    ).toEqual([]);
  });

  it("preserves a template-less keyed session's live policy across parallel opens with changed options", async () => {
    const fake = createFakeVercelProvider();
    const provider = vercelHarness(
      {
        createSandbox: async ({ createOptions, sandboxModule }) =>
          await sandboxModule.Sandbox.create(createOptions),
        loadSandboxModule: async () => fake.sandboxModule as never,
      },
      { networkPolicy: "deny-all" },
      { preparedArtifact: () => ({}) },
    );
    const open = (options?: VercelSandboxRuntimeOptions) =>
      provider.start({ appRoot: "/tmp/test-app-root", options, sandboxName: "tool_session_abc" });
    const first = await open();
    const sessionSandbox = [...fake.sandboxes.values()][0]!;
    await first.sandbox.setNetworkPolicy({ allow: ["github.com"] });
    sessionSandbox.update.mockClear();

    const reopened = await Promise.all([
      open(),
      open({ networkPolicy: "allow-all" }),
      open({ networkPolicy: "deny-all" }),
    ]);

    expect(reopened.map(({ state }) => state)).toEqual([first.state, first.state, first.state]);
    expect(sessionSandbox.update).not.toHaveBeenCalled();

    await first.sandbox.setNetworkPolicy("allow-all");
    sessionSandbox.update.mockClear();
    const resumed = await provider.openSession({
      appRoot: "/tmp/test-app-root",
      existing: first.state,
      sandboxName: "tool_session_abc",
    });

    expect(resumed.sandbox.name).toBe(first.sandbox.name);
    expect(fake.sandboxModule.Sandbox.create).toHaveBeenCalledTimes(1);
    expect(sessionSandbox.update).not.toHaveBeenCalled();
    expect(sessionSandbox.delete).not.toHaveBeenCalled();
  });

  it("brokers credentials through the session's setNetworkPolicy to sandbox.update", async () => {
    const templateSandbox = createMockSandbox({ name: "template" });
    const sessionSandbox = createMockSandbox({ name: "session" });
    const sandboxModule = {
      Sandbox: {
        create: createSandboxesInOrder(templateSandbox, sessionSandbox),
        get: vi.fn().mockResolvedValue(null),
      },
    };

    const provider = createTestVercelSandbox({
      loadSandboxModule: async () => sandboxModule as never,
    });

    await provider.prepare({
      appRoot: "/tmp/test-app-root",
    });

    const handle = await provider.openSession({
      appRoot: "/tmp/test-app-root",
      sandboxName: "session-key",
    });

    expect(handle.sandbox.name).toBe("session");

    await handle.sandbox.setNetworkPolicy({
      allow: {
        "github.com": [{ transform: [{ headers: { authorization: "Basic eC1hY2Nlc3M=" } }] }],
        "*": [],
      },
    });

    expect(sessionSandbox.update).toHaveBeenCalledTimes(1);
    expect(sessionSandbox.update).toHaveBeenCalledWith({
      networkPolicy: {
        allow: {
          "github.com": [{ transform: [{ headers: { authorization: "Basic eC1hY2Nlc3M=" } }] }],
          "*": [],
        },
      },
    });
    expect(sessionSandbox.updateNetworkPolicy).not.toHaveBeenCalled();

    const leasePolicy = {
      allow: {
        "api.github.com": [{ transform: [{ headers: { authorization: "Bearer lease-token" } }] }],
        "*": [],
      },
    } as const;
    await handle.sandbox.setNetworkPolicy(leasePolicy, { persist: false });

    expect(sessionSandbox.update).toHaveBeenCalledTimes(1);
    expect(sessionSandbox.updateNetworkPolicy).toHaveBeenCalledTimes(1);
    expect(sessionSandbox.updateNetworkPolicy).toHaveBeenCalledWith(leasePolicy);

    await handle.sandbox.setNetworkPolicy("allow-all", { persist: true });
    expect(sessionSandbox.update).toHaveBeenCalledTimes(2);
    expect(sessionSandbox.update).toHaveBeenLastCalledWith({ networkPolicy: "allow-all" });
    expect(sessionSandbox.updateNetworkPolicy).toHaveBeenCalledTimes(1);
  });

  it("runs commands in a working directory resolved from /workspace", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    vi.mocked(sessionSandbox.runCommand).mockImplementation(createMockStreamingCommand() as never);
    vi.mocked(sessionSandbox.runCommand).mockClear();

    await handle.sandbox.run({ command: "pwd", workingDirectory: "python-analysis" });
    await handle.sandbox.run({ command: "pwd", workingDirectory: "/tmp" });
    await handle.sandbox.run({ command: "pwd" });

    expect(sessionSandbox.runCommand.mock.calls.map(([options]) => options.cwd)).toEqual([
      "/workspace/python-analysis",
      "/tmp",
      "/workspace",
    ]);
  });

  it("kills a running command when its signal fires", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    const exited = Promise.withResolvers<void>();
    const untilExitOrAbort = (signal: AbortSignal | undefined) =>
      new Promise<void>((resolve, reject) => {
        void exited.promise.then(resolve);
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const kill = vi.fn(async () => exited.resolve());
    const started = Promise.withResolvers<void>();
    vi.mocked(sessionSandbox.runCommand).mockImplementationOnce(
      async (params: {
        readonly onStart?: (command: { kill(): Promise<void> }) => void;
        readonly signal?: AbortSignal;
        readonly stdout?: { write(chunk: string): boolean };
      }) => {
        params.onStart?.({ kill });
        started.resolve();
        params.stdout?.write("started\n");
        await untilExitOrAbort(params.signal).catch(() => {
          throw new DOMException("This operation was aborted", "AbortError");
        });
        return { ...createMockCommandResult(), exitCode: 143, kill };
      },
    );
    const controller = new AbortController();
    const stop = new Error("stop");

    const running = handle.sandbox.run({ signal: controller.signal, command: "sleep 60" });
    const settled = running.then(
      () => undefined,
      (error: unknown) => error,
    );
    await started.promise;
    controller.abort(stop);

    await vi.waitFor(() => expect(kill).toHaveBeenCalledOnce());
    expect(await settled).toBe(stop);
  });

  it("converts Vercel Node file streams to the public Web stream contract", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    sessionSandbox.readFile.mockResolvedValueOnce(
      Readable.from([Buffer.from("hello "), Buffer.from("sandbox")]),
    );

    const stream = await handle.sandbox.readFile({ path: "/workspace/message.txt" });

    expect(stream).not.toBeNull();
    expect(await consumeWebStream(stream!)).toBe("hello sandbox");
    expect(sessionSandbox.readFile).toHaveBeenCalledWith(
      { path: "/workspace/message.txt" },
      { signal: undefined },
    );
  });

  it("reads existing Web file streams", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    const providerStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from("web stream"));
        controller.close();
      },
    });
    sessionSandbox.readFile.mockResolvedValueOnce(providerStream);

    const stream = await handle.sandbox.readFile({ path: "/workspace/message.txt" });

    expect(stream).toBeInstanceOf(ReadableStream);
    expect(await consumeWebStream(stream!)).toBe("web stream");
  });

  it("preserves missing Vercel files as null", async () => {
    const { handle } = await createTestVercelSession();

    await expect(handle.sandbox.readFile({ path: "/workspace/missing.txt" })).resolves.toBeNull();
  });

  it("propagates Vercel file-read errors unchanged", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    const providerError = new Error("provider read failed");
    sessionSandbox.readFile.mockRejectedValueOnce(providerError);

    await expect(handle.sandbox.readFile({ path: "/workspace/message.txt" })).rejects.toBe(
      providerError,
    );
  });

  it("rejects unsupported Vercel file-stream values", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    sessionSandbox.readFile.mockResolvedValueOnce({ readable: true });

    await expect(handle.sandbox.readFile({ path: "/workspace/message.txt" })).rejects.toThrow(
      "Vercel Sandbox returned an unsupported file stream.",
    );
  });

  it("creates with the AI_AGENT default and forwards per-command env when spawning a process", async () => {
    const templateSandbox = createMockSandbox({ name: "template" });
    const sessionSandbox = createMockSandbox({ name: "session" });
    const sandboxModule = {
      Sandbox: {
        create: createSandboxesInOrder(templateSandbox, sessionSandbox),
        get: vi.fn().mockResolvedValue(null),
      },
    };

    const provider = createTestVercelSandbox({
      loadSandboxModule: async () => sandboxModule as never,
    });

    await provider.prepare({
      appRoot: "/tmp/test-app-root",
    });
    const handle = await provider.openSession({
      appRoot: "/tmp/test-app-root",
      sandboxName: "session-key",
    });

    vi.mocked(sessionSandbox.runCommand).mockResolvedValue(createMockDetachedCommand() as never);
    vi.mocked(sessionSandbox.runCommand).mockClear();

    expect(sandboxModule.Sandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({ env: { AI_AGENT: "eve" } }),
    );
    await handle.sandbox.spawn({
      command: "printenv DEPLOY_ENV",
      env: { DEPLOY_ENV: "staging" },
    });

    expect(sessionSandbox.runCommand).toHaveBeenCalledTimes(1);
    expect(sessionSandbox.runCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ["-lc", "printenv DEPLOY_ENV"],
        cmd: "bash",
        detached: true,
        env: { DEPLOY_ENV: "staging" },
      }),
    );

    vi.mocked(sessionSandbox.runCommand).mockImplementationOnce(
      createMockStreamingCommand({ logs: [{ data: "bounded\n", stream: "stdout" }] }) as never,
    );
    const bounded = await spawnBoundedCommand(handle.sandbox, {
      command: "echo bounded",
      env: { DEPLOY_ENV: "staging" },
    });
    expect(await consumeWebStream(bounded.stdout)).toBe("bounded\n");
    await expect(bounded.wait()).resolves.toEqual({ exitCode: 0 });
    expect(sessionSandbox.runCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({
        args: ["-lc", "echo bounded"],
        cmd: "bash",
        detached: false,
        env: { DEPLOY_ENV: "staging" },
      }),
    );
  });

  it("runs internal commands through a single non-login bash request and ignores kill failures on abort", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    vi.mocked(sessionSandbox.runCommand).mockClear();
    vi.mocked(sessionSandbox.runCommand).mockImplementationOnce(
      createMockStreamingCommand({ logs: [{ data: "ok\n", stream: "stdout" }] }) as never,
    );

    await expect(
      runInternalCommand(handle.sandbox, { command: "test -e /workspace/a" }),
    ).resolves.toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "ok\n",
    });
    expect(sessionSandbox.runCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ["--noprofile", "--norc", "-c", "test -e /workspace/a"],
        cmd: "bash",
        detached: false,
      }),
    );

    const kill = vi.fn().mockRejectedValue(new Error("already exited"));
    const started = Promise.withResolvers<void>();
    vi.mocked(sessionSandbox.runCommand).mockImplementationOnce(
      async (params: {
        readonly onStart?: (command: { kill(): Promise<void> }) => void;
        readonly signal?: AbortSignal;
      }) => {
        params.onStart?.({ kill });
        started.resolve();
        await new Promise<void>((_, reject) => {
          params.signal?.addEventListener("abort", () => reject(params.signal?.reason), {
            once: true,
          });
        });
        return createMockCommandResult();
      },
    );
    const controller = new AbortController();
    const stop = new Error("stop internal");
    const pending = runInternalCommand(handle.sandbox, {
      command: "rg needle /workspace",
      signal: controller.signal,
    });
    await started.promise;
    controller.abort(stop);
    await expect(pending).rejects.toBe(stop);
    expect(kill).toHaveBeenCalledOnce();
  });

  it("keeps native env, mounts, and network options when reopening a key with changed options", async () => {
    const fake = createFakeVercelProvider();
    const provider = createTestVercelSandbox({
      loadSandboxModule: async () => fake.sandboxModule as never,
    });
    const first = await provider.start({
      appRoot: "/tmp/test-app-root",
      sandboxName: "immutable-options",
      prepared: {},
      options: {
        env: { AI_AGENT: "alice-bot", REVIEW_VALUE: "initial" },
        mounts: { "/workspace/data": { drive: "initial-drive", mode: "read-write" } },
        networkPolicy: "deny-all",
      },
    });
    const created = fake.sandboxModule.Sandbox.create.mock.calls[0]![0] as MockCreateOptions & {
      env: Record<string, string>;
      mounts: object;
    };
    const sandbox = [...fake.sandboxes.values()][0]!;
    sandbox.runCommand.mockImplementation(
      async (command: {
        args?: readonly string[];
        env?: Record<string, string>;
        onStart?: (handle: { kill(): Promise<void> }) => void;
        stdout?: { write(chunk: string): boolean };
      }) =>
        command.args?.at(-1) === "env"
          ? await createMockStreamingCommand({
              logs: [
                {
                  data: JSON.stringify({ ...created.env, ...command.env }),
                  stream: "stdout",
                },
              ],
            })(command)
          : createMockCommandResult(),
    );
    const readEnv = async (handle: { readonly sandbox: VercelSandboxSession }) =>
      JSON.parse((await handle.sandbox.run({ command: "env" })).stdout);
    expect(await readEnv(first)).toEqual({ AI_AGENT: "alice-bot", REVIEW_VALUE: "initial" });

    const reopened = await provider.start({
      appRoot: "/tmp/test-app-root",
      sandboxName: "immutable-options",
      prepared: { snapshotId: "new-deployment-template" },
      options: {
        env: { AI_AGENT: "bob-bot", REVIEW_VALUE: "changed" },
        mounts: { "/workspace/data": { drive: "changed-drive", mode: "snapshot" } },
        networkPolicy: "allow-all",
      },
    });
    const resumed = await provider.openSession({
      appRoot: "/tmp/test-app-root",
      sandboxName: "immutable-options",
      prepared: {},
      existing: first.state,
    });
    expect(await readEnv(reopened)).toEqual({
      AI_AGENT: "alice-bot",
      REVIEW_VALUE: "initial",
    });
    expect(await readEnv(resumed)).toEqual({ AI_AGENT: "alice-bot", REVIEW_VALUE: "initial" });
    const overridden = await resumed.sandbox.run({
      command: "env",
      env: { REVIEW_VALUE: "per-command" },
    });
    expect(JSON.parse(overridden.stdout)).toEqual({
      AI_AGENT: "alice-bot",
      REVIEW_VALUE: "per-command",
    });
    expect(fake.sandboxes.size).toBe(1);
    expect(created.mounts).toEqual({
      "/workspace/data": { drive: "initial-drive", mode: "read-write" },
    });
    expect(created).toMatchObject({ networkPolicy: "deny-all" });
    expect(sandbox.update.mock.calls.filter(([update]) => "networkPolicy" in update)).toEqual([]);
  });

  it("prepares the base runtime in the template rather than its fresh snapshot-backed session", async () => {
    const templateSandbox = createMockSandbox({ name: "template" });
    const sessionSandbox = createMockSandbox({ name: "session" });
    const sandboxModule = {
      Sandbox: {
        create: createSandboxesInOrder(templateSandbox, sessionSandbox),
        get: vi.fn().mockResolvedValue(null),
      },
    };

    const provider = createTestVercelSandbox({
      loadSandboxModule: async () => sandboxModule as never,
    });

    await provider.prepare({
      appRoot: "/tmp/test-app-root",
    });

    await provider.openSession({
      appRoot: "/tmp/test-app-root",
      sandboxName: "session-key",
    });

    const calls = templateSandbox.runCommand.mock.calls;
    expect(calls).toHaveLength(2);

    const setupCall = calls[0]?.[0] as {
      args?: string[];
      cmd?: string;
      sudo?: boolean;
    };
    expect(setupCall).toMatchObject({ cmd: "bash" });
    expect(setupCall.sudo).toBeUndefined();
    const setupScript = setupCall.args?.[1] ?? "";
    expect(setupScript).toContain("mkdir -p /workspace");
    expect(setupScript).toContain("command -v bash");
    expect(setupScript).toContain("ln -s /proc/self/fd /dev/fd");
    expect(setupScript).toContain("test /dev/fd -ef /proc/self/fd");
    expect(setupScript).not.toContain("apt-get");
    expect(setupScript).not.toContain("gpgv");
    expect(setupScript).not.toContain("node --version");
    expect(setupScript).not.toContain("npm");
    expect(setupScript).not.toContain("python3");
    expect(setupScript).not.toContain("ripgrep");
    expect(setupScript).not.toContain("sudo mkdir");
    expect(setupScript).not.toContain("chown");
    expect(sessionSandbox.runCommand).not.toHaveBeenCalled();
  });

  it("checks the base runtime again after authored preparation and before capturing the snapshot", async () => {
    const template = createMockSandbox({ name: "template" });
    const prepare = vi.fn(async () => {});
    const provider = createTestVercelSandbox({
      loadSandboxModule: async () =>
        ({
          Sandbox: {
            create: createSandboxesInOrder(template),
            get: vi.fn().mockResolvedValue(null),
          },
        }) as never,
      prepare,
    });

    await provider.prepare({ appRoot: "/tmp/test-app-root" });

    expect(template.runCommand).toHaveBeenCalledTimes(2);
    const [initial, final] = template.runCommand.mock.invocationCallOrder;
    expect(initial).toBeLessThan(prepare.mock.invocationCallOrder[0]!);
    expect(final).toBeGreaterThan(prepare.mock.invocationCallOrder[0]!);
    expect(final).toBeLessThan(template.snapshot.mock.invocationCallOrder[0]!);
  });

  it("does not snapshot authored preparation that leaves the base runtime unusable", async () => {
    const template = createMockSandbox({ name: "template" });
    template.runCommand.mockResolvedValueOnce(createMockCommandResult()).mockResolvedValue({
      ...createMockCommandResult(),
      exitCode: 70,
    });
    const prepare = vi.fn(async () => {});
    const provider = createTestVercelSandbox({
      loadSandboxModule: async () =>
        ({
          Sandbox: {
            create: createSandboxesInOrder(template),
            get: vi.fn().mockResolvedValue(null),
          },
        }) as never,
      prepare,
    });

    await expect(provider.prepare({ appRoot: "/tmp/test-app-root" })).rejects.toThrow(
      "Failed to initialize Vercel sandbox base runtime",
    );
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(template.snapshot).not.toHaveBeenCalled();
    expect(template.delete).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "custom-image"])(
    "initializes a fresh image session without a prepared snapshot (%s)",
    async (image) => {
      const session = createMockSandbox({ name: "session" });
      const provider = createTestVercelSandbox({
        createOptions: { image },
        loadSandboxModule: async () =>
          ({
            Sandbox: {
              create: vi.fn().mockResolvedValue(session),
              get: vi.fn().mockResolvedValue(null),
            },
          }) as never,
      });

      await provider.openSession({
        appRoot: "/tmp/test-app-root",
        prepared: {},
        sandboxName: "session-key",
      });

      expect(session.runCommand).toHaveBeenCalledTimes(1);
      expect(session.runCommand).toHaveBeenCalledWith(expect.objectContaining({ cmd: "bash" }));
    },
  );

  it.each([
    { image: "custom-image" },
    { source: { snapshotId: "authored-snapshot", type: "snapshot" as const } },
  ])("keeps base checks for prepared snapshots with custom sources (%j)", async (createOptions) => {
    const session = createMockSandbox({ name: "session" });
    const provider = createTestVercelSandbox({
      createOptions,
      loadSandboxModule: async () =>
        ({
          Sandbox: {
            create: vi.fn().mockResolvedValue(session),
            get: vi.fn().mockResolvedValue(null),
          },
        }) as never,
    });

    await provider.openSession({
      appRoot: "/tmp/test-app-root",
      prepared: { snapshotId: "prepared-snapshot" },
      sandboxName: "session-key",
    });

    expect(session.runCommand).toHaveBeenCalledTimes(1);
  });

  it("retries base runtime setup through sudo when the default user fails", async () => {
    const templateSandbox = createMockSandbox({ name: "template" });
    vi.mocked(templateSandbox.runCommand)
      .mockResolvedValueOnce({
        exitCode: 70,
        stderr: vi.fn().mockResolvedValue("the sandbox image must provide bash\n"),
        stdout: vi.fn().mockResolvedValue(""),
      } as never)
      .mockResolvedValueOnce(createMockCommandResult() as never);

    const sandboxModule = {
      Sandbox: {
        create: createSandboxesInOrder(templateSandbox),
        get: vi.fn().mockResolvedValue(null),
      },
    };

    const provider = createTestVercelSandbox({
      loadSandboxModule: async () => sandboxModule as never,
    });

    await provider.prepare({
      appRoot: "/tmp/test-app-root",
    });

    expect(templateSandbox.runCommand).toHaveBeenCalledTimes(3);
    const firstCall = vi.mocked(templateSandbox.runCommand).mock.calls[0]?.[0] as {
      args?: string[];
      cmd?: string;
    };
    const secondCall = vi.mocked(templateSandbox.runCommand).mock.calls[1]?.[0] as {
      args?: string[];
      cmd?: string;
      sudo?: boolean;
    };
    expect(firstCall).toMatchObject({ args: ["-lc", expect.any(String)], cmd: "bash" });
    expect(secondCall).toMatchObject({
      args: ["-n", "bash", "-lc", firstCall.args?.[1]],
      cmd: "sudo",
    });
    expect(secondCall.sudo).toBeUndefined();
  });

  it("does not append auth guidance to non-auth prewarm errors", async () => {
    const templateSandbox = createMockSandbox({ name: "template" });
    vi.mocked(templateSandbox.runCommand).mockResolvedValue({
      exitCode: 1,
      stderr: vi.fn().mockResolvedValue("the sandbox image must provide bash\n"),
      stdout: vi.fn().mockResolvedValue(""),
    } as never);

    const sandboxModule = {
      Sandbox: {
        create: createSandboxesInOrder(templateSandbox),
        get: vi.fn().mockResolvedValue(null),
      },
    };

    const provider = createTestVercelSandbox({
      loadSandboxModule: async () => sandboxModule as never,
    });

    const prewarm = provider.prepare({
      appRoot: "/tmp/test-app-root",
    });

    await expect(prewarm).rejects.toThrow(/Failed to initialize Vercel sandbox base runtime/);
    await expect(prewarm).rejects.not.toThrow(/Vercel OIDC can authenticate/);
  });

  describe("429 Retry-After rate limits", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    function rateLimitError(retryAfter?: string, status = 429) {
      const headers = new Headers();
      if (retryAfter !== undefined) headers.set("Retry-After", retryAfter);
      return Object.assign(new Error(`Status code ${status} is not ok`), {
        response: new Response(null, { headers, status }),
      });
    }

    function providerWith(Sandbox: Record<string, unknown>) {
      return createTestVercelSandbox({
        loadSandboxModule: async () => ({ Sandbox }) as never,
      });
    }

    it("throws RetryableError with delta-seconds retryAfter and cause during snapshot preparation and session creation", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-11-20T17:00:00.000Z"));
      const expectedRetryAt = new Date("2026-11-20T17:00:45.000Z");

      const cases: readonly {
        readonly cause: Error;
        readonly expectedMessage: RegExp;
        readonly run: (provider: ReturnType<typeof createTestVercelSandbox>) => Promise<unknown>;
      }[] = [
        {
          cause: rateLimitError("45"),
          expectedMessage: /^Failed to prepare Vercel sandbox snapshot:/,
          run: (provider) => provider.prepare({ appRoot: "/tmp/test-app-root" }),
        },
        {
          cause: Object.assign(new Error("Rate limited"), {
            headers: { "Retry-After": "45" },
            status: 429,
          }),
          expectedMessage: /^Failed to open Vercel sandbox session "session-key":/,
          run: (provider) =>
            provider.openSession({
              appRoot: "/tmp/test-app-root",
              prepared: { snapshotId: "prepared-snapshot" },
              sandboxName: "session-key",
            }),
        },
      ];

      for (const { cause, expectedMessage, run } of cases) {
        const provider = providerWith({
          create: vi.fn().mockRejectedValueOnce(cause),
          get: vi.fn().mockResolvedValue(null),
        });
        const error = await run(provider).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(RetryableError);
        expect((error as RetryableError).retryAfter).toEqual(expectedRetryAt);
        expect((error as RetryableError).cause).toBe(cause);
        expect((error as RetryableError).message).toMatch(expectedMessage);
      }
    });

    it("walks nested cause chains and parses HTTP-date Retry-After headers across template lookup, resume, idle, and end", async () => {
      const retryDate = "Wed, 25 Nov 2026 07:28:00 GMT";
      const expectedRetryAt = new Date(retryDate);
      const getCause = rateLimitError(retryDate);
      const provider = providerWith({
        create: vi.fn(),
        get: vi.fn().mockRejectedValue(getCause),
      });
      const recordedState = { sandboxName: "eve-sbx-vercel-recorded", version: 3 } as const;

      for (const run of [
        () => provider.prepare({ appRoot: "/tmp/test-app-root" }),
        () =>
          provider.openSession({
            appRoot: "/tmp/test-app-root",
            existing: recordedState,
            prepared: { snapshotId: "prepared-snapshot" },
            sandboxName: "session-key",
          }),
        () =>
          provider.endSession({
            appRoot: "/tmp/test-app-root",
            sandboxName: "session-key",
            state: recordedState,
          }),
        () =>
          provider.idleSession({
            appRoot: "/tmp/test-app-root",
            sandboxName: "session-key",
            state: recordedState,
          }),
      ]) {
        const error = await run().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(RetryableError);
        expect((error as RetryableError).retryAfter).toEqual(expectedRetryAt);
        expect(((error as RetryableError).cause as Error).cause).toBe(getCause);
      }
    });

    it("keeps throwing an ordinary Error when 429 lacks a valid Retry-After or status is not 429", async () => {
      for (const failure of [
        rateLimitError(undefined),
        rateLimitError(""),
        rateLimitError("soon"),
        rateLimitError("wait 10"),
        rateLimitError("-5"),
        rateLimitError("1.5"),
        rateLimitError("9007199254740991"),
        rateLimitError("30", 503),
      ]) {
        const provider = providerWith({
          create: vi.fn().mockRejectedValueOnce(failure),
          get: vi.fn().mockResolvedValue(null),
        });
        const error = await provider
          .openSession({
            appRoot: "/tmp/test-app-root",
            prepared: { snapshotId: "prepared-snapshot" },
            sandboxName: "session-key",
          })
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(RetryableError);
        expect((error as Error).cause).toBe(failure);
      }
    });

    it("retries short Vercel vCPU ramp 429 hints inline and succeeds when capacity frees up", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-04-20T12:00:00.000Z"));
      const sandbox = createMockSandbox({ name: "session-key" });
      const vcpuRampError = Object.assign(
        new Error(
          "Status code 429 is not ok: Sandbox vCPU allocation limit exceeded; Requested: 2 vCPUs; Available now: 1 vCPU; Retry: wait about 1 second before retrying this same request",
        ),
        { response: new Response(null, { status: 429 }) },
      );
      const create = vi.fn().mockRejectedValueOnce(vcpuRampError).mockResolvedValueOnce(sandbox);
      const get = vi.fn().mockResolvedValue(null);
      const provider = providerWith({ create, get });

      const pending = provider.openSession({
        appRoot: "/tmp/test-app-root",
        prepared: { snapshotId: "prepared-snapshot" },
        sandboxName: "session-key",
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(pending).resolves.toBeDefined();
      expect(create).toHaveBeenCalledTimes(2);
    });

    it("escalates short 429 hints to RetryableError once inline retries are exhausted", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-04-20T12:00:00.000Z"));
      const vcpuRampError = Object.assign(
        new Error(
          "Status code 429 is not ok: Sandbox vCPU allocation limit exceeded; Retry: wait about 1 second before retrying this same request",
        ),
        { response: new Response(null, { status: 429 }) },
      );
      const create = vi.fn().mockRejectedValue(vcpuRampError);
      const get = vi.fn().mockResolvedValue(null);
      const provider = providerWith({ create, get });

      const caughtPromise = provider
        .openSession({
          appRoot: "/tmp/test-app-root",
          prepared: { snapshotId: "prepared-snapshot" },
          sandboxName: "session-key",
        })
        .catch((caught: unknown) => caught);
      await vi.advanceTimersByTimeAsync(20_000);
      const error = await caughtPromise;

      expect(create).toHaveBeenCalledTimes(4);
      expect(error).toBeInstanceOf(RetryableError);
      expect((error as RetryableError).retryAfter).toBeInstanceOf(Date);
    });

    it("aborts inline 429 retry immediately when the caller signal aborts", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-04-20T12:00:00.000Z"));
      const vcpuRampError = Object.assign(
        new Error(
          "Status code 429 is not ok: Sandbox vCPU allocation limit exceeded; Retry: wait about 2 seconds before retrying this same request",
        ),
        { response: new Response(null, { status: 429 }) },
      );
      const get = vi.fn().mockRejectedValue(vcpuRampError);
      const provider = providerWith({ get });
      const controller = new AbortController();

      const caughtPromise = provider
        .idleSession({
          appRoot: "/tmp/test-app-root",
          sandboxName: "session-key",
          signal: controller.signal,
          state: { sandboxName: "session-key", version: 3 },
        })
        .catch((caught: unknown) => caught);
      await vi.advanceTimersByTimeAsync(100);
      controller.abort(new Error("caller cancelled"));
      const error = await caughtPromise;

      expect(get).toHaveBeenCalledTimes(1);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("caller cancelled");
    });
  });
});

describe("Vercel active timeout", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(async () => {
    await shutdownActiveSandboxConnections();
    vi.useRealTimers();
  });

  async function runtimeSession() {
    const sessionSandbox = createMockSandbox({ name: "session" });
    const fake = createFakeVercelProvider(sessionSandbox);
    const environment = defineSandboxProvider({
      name: "vercel",
      environment: () =>
        createVercelImplementation({
          createSandbox: async ({ createOptions, sandboxModule }) =>
            sandboxModule.Sandbox.create(createOptions),
          loadSandboxModule: async () => fake.sandboxModule as never,
        }),
    }).environment();
    const access = await ensureSandboxAccess({
      compiledArtifactsSource: { kind: "bundled" },
      nodeId: "__root__",
      sessionId: "timeout-test",
      state: null,
      registry: {
        sandbox: {
          definition: {
            environment,
            kind: "independent",
            logicalPath: "sandbox.ts",
            selector: defineSandbox(() => environment.open()),
            revisionHash: "hash",
            sourceId: "sandbox",
            sourceKind: "module",
          },
          workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
        },
      },
    });
    const sandbox = await access.get();
    if (sandbox === null) throw new Error("Expected a sandbox");
    return { access, sandbox, sessionSandbox };
  }

  it.each(["release", "stop-reuse", "stop-reopen-reuse"] as const)(
    "ends renewal at scope %s without losing shutdown cleanup",
    async (lifecycle) => {
      const { access, sandbox, sessionSandbox } = await runtimeSession();
      if (lifecycle !== "release") await access.stop();
      if (lifecycle === "stop-reopen-reuse") await access.get();
      const finished = Promise.withResolvers<{ exitCode: number }>();
      const command = createMockDetachedCommand();
      command.wait.mockReturnValue(finished.promise);
      sessionSandbox.runCommand.mockResolvedValue(command);
      const process = await sandbox.spawn({ command: "train" });
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      const extend = sessionSandbox.currentSession().extendTimeout;
      expect(extend).toHaveBeenCalled();
      const calls = extend.mock.calls.length;
      const stops = sessionSandbox.stop.mock.calls.length;
      await access.release();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(extend).toHaveBeenCalledTimes(calls);
      expect(sessionSandbox.stop).toHaveBeenCalledTimes(stops);
      await expect(sandbox.spawn({ command: "orphan" })).rejects.toThrow(
        "finished execution scope",
      );
      finished.resolve({ exitCode: 0 });
      await process.wait();
      await shutdownActiveSandboxConnections();
      expect(sessionSandbox.stop).toHaveBeenCalledTimes(stops + 1);
    },
  );

  it("deletes the sandbox even when an overlapping stop fails", async () => {
    const { access, sessionSandbox } = await runtimeSession();
    const stopped = Promise.withResolvers<void>();
    sessionSandbox.stop.mockReturnValueOnce(stopped.promise);
    const stopping = access.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionSandbox.stop).toHaveBeenCalledTimes(1);
    const ending = access.end("completed");
    await vi.advanceTimersByTimeAsync(0);
    const failedStop = expect(stopping).rejects.toThrow("stop failed");
    stopped.reject(new Error("stop failed"));
    await failedStop;
    await ending;
    expect(sessionSandbox.delete).toHaveBeenCalledTimes(1);
    await access.release();
  });

  async function runningCommand() {
    const { handle, sessionSandbox } = await createTestVercelSession();
    const finished = Promise.withResolvers<{ exitCode: number }>();
    const command = createMockDetachedCommand();
    command.wait.mockReturnValue(finished.promise);
    sessionSandbox.runCommand.mockResolvedValue(command);
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    const abort = new AbortController();
    const process = await handle.sandbox.spawn({ command: "train", signal: abort.signal });
    return { handle, sessionSandbox, finished, command, process, abort };
  }

  it("renews before use and throughout a long command without concurrent operations adding time twice", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    const session = sessionSandbox.currentSession();
    const extension = Promise.withResolvers<void>();
    session.extendTimeout.mockImplementationOnce(async (duration) => {
      await extension.promise;
      session.timeout += duration;
    });
    const finished = Promise.withResolvers<{ exitCode: number }>();
    const command = createMockDetachedCommand();
    command.wait.mockReturnValue(finished.promise);
    sessionSandbox.runCommand.mockResolvedValue(command);
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    const spawning = handle.sandbox.spawn({ command: "train" });
    const files = Promise.all([
      handle.sandbox.readTextFile({ path: "missing" }),
      handle.sandbox.removePath({ path: "old", force: true }),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(session.extendTimeout).toHaveBeenCalledTimes(1);
    extension.resolve();
    const process = await spawning;
    await files;
    await vi.advanceTimersByTimeAsync(65 * 60_000);
    expect(session.extendTimeout.mock.calls.length).toBeGreaterThan(1);
    expect(session.startedAt.getTime() + session.timeout).toBeGreaterThan(Date.now());
    finished.resolve({ exitCode: 0 });
    expect(await process.wait()).toEqual({ exitCode: 0 });
    const calls = session.extendTimeout.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(session.extendTimeout).toHaveBeenCalledTimes(calls);
    await sandboxConnectionDisposal(handle.connection)?.();
  });

  it.each(["dispose", "stop", "abort", "kill"] as const)(
    "stops renewing on %s even if command completion has not arrived",
    async (ending) => {
      const { handle, sessionSandbox, finished, process, abort } = await runningCommand();
      const extend = sessionSandbox.currentSession().extendTimeout;
      if (ending === "dispose") await sandboxConnectionDisposal(handle.connection)?.();
      if (ending === "stop") await handle.connection.stop();
      if (ending === "abort") abort.abort();
      if (ending === "kill") await process.kill();
      const calls = extend.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(extend).toHaveBeenCalledTimes(calls);
      finished.resolve({ exitCode: 0 });
      await process.wait();
      await sandboxConnectionDisposal(handle.connection)?.();
    },
  );

  it("retries a failed extension without failing the command, and never resumes a stopped session to renew", async () => {
    const { handle, sessionSandbox, finished, process } = await runningCommand();
    const session = sessionSandbox.currentSession();
    session.extendTimeout.mockRejectedValueOnce(new Error("temporary failure"));
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(session.extendTimeout).toHaveBeenCalledTimes(3);
    expect(session.startedAt.getTime() + session.timeout).toBeGreaterThan(Date.now());
    session.status = "stopped";
    const calls = session.extendTimeout.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(session.extendTimeout).toHaveBeenCalledTimes(calls);
    finished.resolve({ exitCode: 0 });
    expect(await process.wait()).toEqual({ exitCode: 0 });
    await sandboxConnectionDisposal(handle.connection)?.();
  });

  it("renews for a new operation immediately after the last operation cancels an extension", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    const session = sessionSandbox.currentSession();
    session.extendTimeout.mockImplementationOnce(
      (_duration, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
            once: true,
          });
        }),
    );
    await vi.advanceTimersByTimeAsync(29 * 60_000 + 50_000);
    const controller = new AbortController();
    const first = expect(
      handle.sandbox.readTextFile({ path: "missing", signal: controller.signal }),
    ).rejects.toThrow("cancelled");
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error("cancelled"));
    await handle.sandbox.removePath({ path: "old", force: true });
    await first;
    expect(session.extendTimeout).toHaveBeenCalledTimes(2);
    expect(session.startedAt.getTime() + session.timeout).toBeGreaterThan(Date.now() + 60_000);
    await sandboxConnectionDisposal(handle.connection)?.();
  });

  it("keeps a file transfer alive until the reader cancels it", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    const canceled = Promise.withResolvers<void>();
    const cancel = vi.fn(() => canceled.promise);
    sessionSandbox.readFile.mockResolvedValue(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1]));
        },
        cancel,
      }),
    );
    const stream = await handle.connection.readFile({ path: "/workspace/large" });
    if (!(stream instanceof ReadableStream)) throw new Error("Expected a file stream");
    await vi.advanceTimersByTimeAsync(65 * 60_000);
    const session = sessionSandbox.currentSession();
    expect(session.startedAt.getTime() + session.timeout).toBeGreaterThan(Date.now());
    const canceling = stream.cancel();
    expect(cancel).toHaveBeenCalledOnce();
    const calls = session.extendTimeout.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(session.extendTimeout).toHaveBeenCalledTimes(calls);
    canceled.resolve();
    await canceling;
    await sandboxConnectionDisposal(handle.connection)?.();
  });

  it("aborts renewal before stopping compute and waits for stop before reusing the handle", async () => {
    const { handle, sessionSandbox, finished, process } = await runningCommand();
    let renewalSignal: AbortSignal | undefined;
    sessionSandbox.currentSession().extendTimeout.mockImplementationOnce((_duration, options) => {
      renewalSignal = options?.signal;
      return new Promise((_resolve, reject) => {
        renewalSignal?.addEventListener("abort", () => reject(renewalSignal?.reason), {
          once: true,
        });
      });
    });
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(renewalSignal?.aborted).toBe(false);
    const stopped = Promise.withResolvers<void>();
    sessionSandbox.stop.mockImplementationOnce(async () => {
      expect(renewalSignal?.aborted).toBe(true);
      await stopped.promise;
    });
    const stopping = handle.connection.stop();
    await vi.advanceTimersByTimeAsync(0);
    const reading = handle.sandbox.readTextFile({ path: "missing" });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionSandbox.readFile).not.toHaveBeenCalled();
    stopped.resolve();
    await stopping;
    expect(await reading).toBeNull();
    finished.resolve({ exitCode: 0 });
    await process.wait();
    await sandboxConnectionDisposal(handle.connection)?.();
  });

  it("supports per-step reopen, timeout safety margin, and health tracking only on fatal errors", async () => {
    const { handle, sessionSandbox } = await createTestVercelSession();
    const pooling = sandboxConnectionPooling(handle.connection);
    expect(pooling).toBeDefined();
    expect(pooling!.isReusable?.()).toBe(true);

    await sandboxConnectionDisposal(handle.connection)?.();
    await expect(handle.sandbox.removePath({ path: "old", force: true })).rejects.toThrow(
      /finished execution scope/,
    );
    expect(pooling!.isReusable?.()).toBe(true);

    const reopened = pooling!.reopen();
    sessionSandbox.fs.rm.mockRejectedValueOnce(
      Object.assign(new Error("bad path"), { status: 400 }),
    );
    await expect(reopened.removePath({ path: "bad", force: false })).rejects.toThrow("bad path");
    expect(pooling!.isReusable?.()).toBe(true);

    await vi.advanceTimersByTimeAsync(29 * 60_000 + 50_000);
    expect(pooling!.isReusable?.()).toBe(false);

    const session = sessionSandbox.currentSession();
    session.timeout = 60 * 60_000;
    expect(pooling!.isReusable?.()).toBe(true);

    sessionSandbox.fs.rm.mockRejectedValueOnce(Object.assign(new Error("gone"), { status: 410 }));
    await expect(reopened.removePath({ path: "old", force: true })).rejects.toThrow("gone");
    expect(pooling!.isReusable?.()).toBe(false);
    await sandboxConnectionDisposal(reopened)?.();
  });
});
