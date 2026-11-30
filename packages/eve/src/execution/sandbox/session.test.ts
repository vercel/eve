import { describe, expect, it, vi } from "vitest";

import { withRuntimeSandboxLifecycle } from "#context/build-callback-context.js";
import { bindSandboxAbortSignal } from "#execution/sandbox/abort-bound-session.js";
import {
  runInternalCommand,
  spawnBoundedCommand,
  withConnectionFastPaths,
} from "#execution/sandbox/internal-shell.js";
import { createConnectionSession } from "#execution/sandbox/session.js";
import { bufferToStream, streamToBuffer } from "#execution/sandbox/stream-utils.js";
import type { SandboxConnection } from "#sandbox/provider.js";
import type { SandboxProcess } from "#shared/sandbox-session.js";

function syntheticProcess(input: { exitCode?: number; stdout?: string }): SandboxProcess {
  return {
    stdout: bufferToStream(Buffer.from(input.stdout ?? "", "utf8")),
    stderr: bufferToStream(new Uint8Array()),
    async wait() {
      return { exitCode: input.exitCode ?? 0 };
    },
    async kill() {},
  };
}

function memoryConnection(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial).map(([path, text]) => [path, Buffer.from(text)]));
  const connection = {
    extensions: { ping: async () => "pong" },
    readFile: vi.fn(
      async ({ path }: { readonly path: string }): Promise<Uint8Array | null> =>
        files.get(path) ?? null,
    ),
    removePath: vi.fn(async () => {}),
    spawn: vi.fn(async () => syntheticProcess({ stdout: "hello" })),
    stop: vi.fn(async () => {}),
    writeFiles: vi.fn(
      async (options: { readonly files: readonly { content: Uint8Array; path: string }[] }) => {
        for (const file of options.files) files.set(file.path, Buffer.from(file.content));
      },
    ),
  } satisfies SandboxConnection<{ ping(): Promise<string> }>;
  return { connection, files };
}

describe("createConnectionSession", () => {
  it("resolves every path and working directory from /workspace", async () => {
    const { connection, files } = memoryConnection();
    const session = createConnectionSession(connection);

    await session.writeTextFile({ content: "hi", path: "notes/./a.txt" });
    await session.writeFiles({ files: [{ content: new Uint8Array([1]), path: "/tmp/b.bin" }] });
    await session.run({ command: "ls", workingDirectory: "src" });
    await session.run({ command: "pwd" });
    await session.removePath({ force: true, path: "../tmp/x", recursive: true });

    expect(session.resolvePath("notes/todo.txt")).toBe("/workspace/notes/todo.txt");
    expect([...files.keys()]).toEqual(["/workspace/notes/a.txt", "/tmp/b.bin"]);
    expect(connection.spawn.mock.calls).toEqual([
      [{ signal: undefined, command: "ls", env: {}, workingDirectory: "/workspace/src" }],
      [{ signal: undefined, command: "pwd", env: {}, workingDirectory: "/workspace" }],
    ]);
    expect(connection.removePath).toHaveBeenCalledWith({
      signal: undefined,
      force: true,
      path: "/tmp/x",
      recursive: true,
    });
  });

  it("resolves from the connection's declared workspaceRoot, which must be absolute", async () => {
    const { connection, files } = memoryConnection();
    const session = createConnectionSession({ ...connection, workspaceRoot: "/srv/app/" });

    await session.writeTextFile({ content: "hi", path: "a.txt" });
    await session.run({ command: "pwd" });

    expect(session.resolvePath(".")).toBe("/srv/app");
    expect([...files.keys()]).toEqual(["/srv/app/a.txt"]);
    expect(connection.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ workingDirectory: "/srv/app" }),
    );
    expect(() => createConnectionSession({ ...connection, workspaceRoot: "srv/app" })).toThrow(
      'Sandbox connection workspaceRoot must be an absolute path, but received "srv/app".',
    );
  });

  it("implements run over spawn and merges the connection's extensions", async () => {
    const session = createConnectionSession(memoryConnection().connection);

    await expect(session.run({ command: "echo hello" })).resolves.toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "hello",
    });
    await expect(session.ping()).resolves.toBe("pong");
  });

  it("passes stdin to the connection and rejects a process without one", async () => {
    const { connection } = memoryConnection();
    const kill = vi.fn(async () => {});
    connection.spawn.mockResolvedValueOnce({ ...syntheticProcess({}), kill });
    const session = createConnectionSession(connection);

    await expect(session.spawn({ command: "cat", stdin: true })).rejects.toThrow(
      "This sandbox provider does not support `stdin` on spawn.",
    );
    expect(connection.spawn).toHaveBeenCalledWith(expect.objectContaining({ stdin: true }));
    expect(kill).toHaveBeenCalledOnce();
  });

  it("rejects connection extensions that would replace a session member", () => {
    const { connection } = memoryConnection();
    expect(() =>
      createConnectionSession({ ...connection, extensions: { run: async () => "mine" } } as never),
    ).toThrow(
      "Sandbox connection extensions cannot replace the session members eve provides: run.",
    );
  });

  it("reads bytes or a stream from the connection in every read variant", async () => {
    const { connection } = memoryConnection({ "/workspace/a.bin": "\u0000\u0001" });
    const session = createConnectionSession(connection);

    await expect(session.readBinaryFile({ path: "a.bin" })).resolves.toEqual(
      Buffer.from([0x00, 0x01]),
    );
    await expect(session.readBinaryFile({ path: "missing.bin" })).resolves.toBeNull();
    connection.readFile.mockResolvedValueOnce(new Blob(["streamed"]).stream() as never);
    await expect(session.readTextFile({ path: "b.txt" })).resolves.toBe("streamed");
    const stream = await session.readFile({ path: "a.bin" });
    expect(await streamToBuffer(stream!)).toEqual(Buffer.from([0x00, 0x01]));
  });

  it("writes stream, binary, and encoded text content as bytes", async () => {
    const { connection, files } = memoryConnection();
    const session = createConnectionSession(connection);
    const bytes = new Uint8Array([0x00, 0x01, 0x02, 0xff]);

    await session.writeFile({ content: bufferToStream(Buffer.from("buy milk")), path: "a.txt" });
    await session.writeBinaryFile({ content: bytes, path: "b.bin" });
    await session.writeTextFile({ content: "aGk=", encoding: "base64", path: "c.txt" });

    expect(files.get("/workspace/a.txt")?.toString()).toBe("buy milk");
    expect(files.get("/workspace/b.bin")).toEqual(Buffer.from(bytes));
    expect(files.get("/workspace/c.txt")?.toString()).toBe("hi");
  });

  it.each([
    ["one line", "alpha\nbeta\ngamma\n", { endLine: 2, startLine: 2 }, "beta\n"],
    ["a range", "one\ntwo\nthree\nfour\n", { endLine: 3, startLine: 2 }, "two\nthree\n"],
    ["through EOF", "a\nb\nc", { startLine: 2 }, "b\nc"],
    ["a clamped end", "a\nb\n", { endLine: 999, startLine: 1 }, "a\nb\n"],
    ["a start past EOF", "only\n", { startLine: 5 }, ""],
    ["from line 1", "a\nb\nc\n", { endLine: 2 }, "a\nb\n"],
    [
      "CRLF endings",
      "alpha\r\nbeta\r\ngamma\r\n",
      { endLine: 2, startLine: 1 },
      "alpha\r\nbeta\r\n",
    ],
    ["bare CR endings", "alpha\rbeta\rgamma\r", { endLine: 2, startLine: 2 }, "beta\r"],
    ["no trailing newline", "first\nsecond", { endLine: 2, startLine: 2 }, "second"],
  ])("reads %s of a text file", async (_, content, range, expected) => {
    const session = createConnectionSession(
      memoryConnection({ "/workspace/f.txt": content }).connection,
    );
    await expect(session.readTextFile({ path: "f.txt", ...range })).resolves.toBe(expected);
  });

  it.each([
    [{ startLine: 1.5 }, "startLine must be a positive integer (1-based)."],
    [{ startLine: 0 }, "startLine must be a positive integer (1-based)."],
    [{ endLine: -1 }, "endLine must be a positive integer (1-based)."],
    [{ endLine: 3, startLine: 5 }, "startLine must not be greater than endLine."],
  ])("rejects the line range %j", async (range, message) => {
    const session = createConnectionSession(memoryConnection().connection);
    await expect(session.readTextFile({ path: "f.txt", ...range })).rejects.toThrow(message);
  });

  it("forwards connection fast paths across runtime lifecycle and abort wrappers", async () => {
    const { connection } = memoryConnection();
    const runFast = vi.fn(async () => ({ exitCode: 0, stderr: "", stdout: "fast\n" }));
    const runLogin = vi.fn(async () => ({ exitCode: 0, stderr: "", stdout: "login\n" }));
    const spawnBounded = vi.fn(async () => syntheticProcess({ stdout: "bounded\n" }));
    withConnectionFastPaths(connection, { runFast, runLogin, spawnBounded });
    const controller = new AbortController();
    const session = bindSandboxAbortSignal(
      withRuntimeSandboxLifecycle(
        createConnectionSession(connection),
        async () => {},
        async () => {},
      ),
      controller.signal,
    );

    await expect(session.run({ command: "echo login", workingDirectory: "src" })).resolves.toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "login\n",
    });
    await expect(
      runInternalCommand(session, { command: "test -e a", workingDirectory: "src" }),
    ).resolves.toEqual({ exitCode: 0, stderr: "", stdout: "fast\n" });
    const bounded = await spawnBoundedCommand(session, { command: "ls", workingDirectory: "src" });
    await expect(bounded.wait()).resolves.toEqual({ exitCode: 0 });
    expect(connection.spawn).not.toHaveBeenCalled();
    expect(runLogin).toHaveBeenCalledWith({
      command: "echo login",
      env: {},
      signal: expect.any(AbortSignal),
      workingDirectory: "/workspace/src",
    });
    expect(runFast).toHaveBeenCalledWith({
      command: "test -e a",
      env: {},
      signal: expect.any(AbortSignal),
      workingDirectory: "/workspace/src",
    });
    expect(spawnBounded).toHaveBeenCalledWith({
      command: "ls",
      env: {},
      signal: expect.any(AbortSignal),
      workingDirectory: "/workspace/src",
    });
  });

  it("bounds internal command output collection on the spawn fallback path and kills on overflow", async () => {
    const { connection } = memoryConnection();
    let pulls = 0;
    let resolveWait!: (result: { exitCode: number }) => void;
    const kill = vi.fn(async () => {
      resolveWait({ exitCode: 137 });
    });
    const chunk = new Uint8Array(1024).fill(0x39);
    connection.spawn.mockResolvedValueOnce({
      kill,
      stderr: bufferToStream(new Uint8Array()),
      stdout: new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          controller.enqueue(chunk);
        },
      }),
      wait: () =>
        new Promise<{ exitCode: number }>((resolve) => {
          resolveWait = resolve;
        }),
    });
    const session = createConnectionSession(connection);

    await expect(
      runInternalCommand(session, { command: "cat huge", maxOutputBytes: 2048 }),
    ).rejects.toThrow("Sandbox internal command output exceeded the 2048-byte limit.");
    expect(kill).toHaveBeenCalledOnce();
    expect(pulls).toBeLessThanOrEqual(4);
  });

  it("shares connection fast paths, session fast paths, and disposal hooks across module evaluations", async () => {
    vi.resetModules();
    const providerFastPaths = await import("#execution/sandbox/internal-shell.js");
    const providerDisposal = await import("#execution/sandbox/connection-disposal.js");
    const { connection } = memoryConnection();
    const session = {};
    const dispose = vi.fn(async () => {});
    providerFastPaths.withConnectionFastPaths(connection, { skillsRoot: "/skills" });
    providerFastPaths.withSessionFastPaths(session, { jobsRoot: "/jobs", skillsRoot: "/skills" });
    providerDisposal.withSandboxConnectionDisposal(connection, dispose);

    vi.resetModules();
    const runtimeFastPaths = await import("#execution/sandbox/internal-shell.js");
    const runtimeDisposal = await import("#execution/sandbox/connection-disposal.js");

    expect(runtimeFastPaths.getConnectionFastPaths(connection)?.skillsRoot).toBe("/skills");
    expect(runtimeFastPaths.getSessionSkillsRoot(session)).toBe("/skills");
    expect(runtimeFastPaths.getSessionJobsRoot(session)).toBe("/jobs");
    await runtimeDisposal.sandboxConnectionDisposal(connection)?.();
    expect(dispose).toHaveBeenCalledOnce();
  });
});
