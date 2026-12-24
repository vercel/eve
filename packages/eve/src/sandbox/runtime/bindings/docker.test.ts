import { describe, expect, it, vi } from "vitest";

import { createDockerSandboxHarness } from "#testing/sandbox/docker-sandbox-runtime.js";
import { createFakeDockerCli } from "#testing/sandbox/fake-docker-cli.js";
import type { DockerCli } from "#sandbox/runtime/bindings/docker-cli.js";
import { createDockerConnection } from "#sandbox/runtime/bindings/docker-connection.js";
import { ensureDockerBaseImage } from "#sandbox/runtime/bindings/docker-templates.js";
import { loginShellExecArgs } from "#sandbox/runtime/internal-shell.js";

function createContainerStoreCli() {
  let exists = false;
  const run: DockerCli["run"] = vi.fn(async (args: readonly string[]) => {
    if (args[0] === "rm") {
      const gone = !exists;
      exists = false;
      return {
        exitCode: gone ? 1 : 0,
        stderr: gone ? "Error response from daemon: No such container: eve-sbx" : "",
        stdout: "",
        stdoutBytes: Buffer.alloc(0),
      };
    }
    if (args[0] === "run") exists = true;
    if ((args[0] === "container" || args[0] === "stop") && !exists) {
      return {
        exitCode: 1,
        stderr: "Error: No such container: eve-sbx",
        stdout: "",
        stdoutBytes: Buffer.alloc(0),
      };
    }
    return {
      exitCode: 0,
      stderr: "",
      stdout:
        args[0] === "container" && args[3] === "{{.State.Running}}"
          ? "true\n"
          : args[0] === "container" && args[3] === "{{.Id}}"
            ? "container-id-1\n"
            : "",
      stdoutBytes: Buffer.alloc(0),
    };
  });
  const dockerCli: DockerCli = {
    run,
    stream() {
      throw new Error("stream is not used by this test");
    },
  };
  return { dockerCli, run };
}

describe("Docker sandbox deletion", () => {
  it("keeps an old handle bound to the deleted container identity", async () => {
    let containerId = "container-id-1";
    const run: DockerCli["run"] = vi.fn(async (args: readonly string[]) => ({
      exitCode: 0,
      stderr: "",
      stdout:
        args[0] === "container" && args[3] === "{{.State.Running}}"
          ? "true\n"
          : args[0] === "container" && args[3] === "{{.Id}}"
            ? `${containerId}\n`
            : "",
      stdoutBytes: Buffer.alloc(0),
    }));
    const dockerCli: DockerCli = {
      run,
      stream() {
        throw new Error("stream is not used by this test");
      },
    };
    const provider = createDockerSandboxHarness({
      cli: dockerCli,
      preparedArtifact: () => ({ imageReference: "prepared-image" }),
      runtimeOptions: {},
    });
    const session = { appRoot: "/tmp/eve-app", sandboxName: "session-key" };
    const oldHandle = await provider.start(session);
    await provider.endSession({ ...session, reason: "deleted", state: oldHandle.state });
    containerId = "container-id-2";
    await provider.openSession({
      appRoot: "/tmp/eve-app",
      sandboxName: "session-key",
    });
    vi.mocked(run).mockClear();

    await oldHandle.sandbox.writeTextFile({ content: "stale", path: "/workspace/stale.txt" });

    expect(run).toHaveBeenCalledWith(
      expect.arrayContaining(["container-id-1"]),
      expect.objectContaining({ stdin: expect.any(Uint8Array) }),
    );
    expect(run).not.toHaveBeenCalledWith(
      expect.arrayContaining(["container-id-2"]),
      expect.anything(),
    );
  });

  it("deletes the session container by name with the caller's signal, even when it is already gone", async () => {
    const { dockerCli, run } = createContainerStoreCli();
    const provider = createDockerSandboxHarness({
      cli: dockerCli,
      preparedArtifact: () => ({ imageReference: "image-a" }),
      runtimeOptions: {},
    });
    const session = { appRoot: "/tmp/eve-app", sandboxName: "session-key" };
    const { state } = await provider.start(session);
    const signal = new AbortController().signal;

    vi.mocked(run).mockClear();
    await provider.endSession({ ...session, signal, reason: "deleted", state });
    await provider.endSession({ ...session, signal, reason: "deleted", state });
    expect(vi.mocked(run).mock.calls.filter(([args]) => args[0] === "rm")).toEqual([
      [["rm", "-f", state.containerName], { signal }],
      [["rm", "-f", state.containerName], { signal }],
    ]);
  });
});

describe("Docker sandbox session identity", () => {
  it("names the container from the session key alone and removes it by key at session end", async () => {
    const { dockerCli, run } = createContainerStoreCli();
    const provider = createDockerSandboxHarness({
      cli: dockerCli,
      preparedArtifact: () => ({ imageReference: "image-a" }),
      runtimeOptions: {},
    });
    const session = { appRoot: "/tmp/eve-app", sandboxName: "session-key" };

    const { state } = await provider.start(session);
    const later = await provider.start({
      ...session,
      options: { networkPolicy: "deny-all" },
      prepared: { imageReference: "image-b" },
    });
    expect(later.state).toEqual(state);

    vi.mocked(run).mockClear();
    await provider.endSession({ ...session, state: null });
    expect(vi.mocked(run).mock.calls.map(([args]) => args)).toEqual([
      ["rm", "-f", state.containerName],
    ]);
  });
});

describe("Docker sandbox idle stop", () => {
  it("stops the session container by name without starting it, and succeeds once it is gone", async () => {
    const { dockerCli, run } = createContainerStoreCli();
    const provider = createDockerSandboxHarness({
      cli: dockerCli,
      preparedArtifact: () => ({ imageReference: "image-a" }),
      runtimeOptions: {},
    });
    const session = { appRoot: "/tmp/eve-app", sandboxName: "session-key" };
    const { state } = await provider.start(session);

    vi.mocked(run).mockClear();
    const { signal } = new AbortController();
    await provider.idleSession({ ...session, signal, state });
    expect(vi.mocked(run).mock.calls[0]?.[1]).toEqual(expect.objectContaining({ signal }));
    await provider.idleSession({ ...session, state: null });
    await provider.endSession({ ...session, state });
    await expect(provider.idleSession({ ...session, state: null })).resolves.toBeUndefined();

    expect(vi.mocked(run).mock.calls.map(([args]) => args)).toEqual([
      ["stop", "-t", "0", state.containerName],
      ["stop", "-t", "0", state.containerName],
      ["rm", "-f", state.containerName],
      ["stop", "-t", "0", state.containerName],
    ]);
  });
});

describe("Docker sandbox network policy", () => {
  it("rejects a domain allow-list at open before creating a container", async () => {
    const run = vi.fn<DockerCli["run"]>();
    const provider = createDockerSandboxHarness({
      cli: {
        run,
        stream() {
          throw new Error("stream is not used by this test");
        },
      },
      preparedArtifact: () => ({ imageReference: "image-a" }),
      runtimeOptions: {},
    });

    await expect(
      provider.start({
        appRoot: "/tmp/eve-app",
        options: { networkPolicy: { allow: ["example.com"] } } as never,
        sandboxName: "session-key",
      }),
    ).rejects.toThrow(/supports only the "allow-all" and "deny-all"/);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("ensureDockerBaseImage", () => {
  const image = "ghcr.io/vercel/eve:dockerfile-a22b7f0d63c2";

  it("retries transient registry EOF errors until pull succeeds", async () => {
    let pulls = 0;
    const run = vi.fn<DockerCli["run"]>(async (args) => {
      if (args[0] === "image") {
        return { exitCode: 1, stderr: "No such image", stdout: "", stdoutBytes: Buffer.alloc(0) };
      }
      pulls += 1;
      if (pulls === 1) {
        return {
          exitCode: 1,
          stderr: `Error response from daemon: Head "https://ghcr.io/v2/vercel/eve/manifests/tag": EOF`,
          stdout: "",
          stdoutBytes: Buffer.alloc(0),
        };
      }
      return { exitCode: 0, stderr: "", stdout: "", stdoutBytes: Buffer.alloc(0) };
    });

    await ensureDockerBaseImage(
      {
        run,
        stream: () => {
          throw new Error("unused");
        },
      },
      { image, pullPolicy: "if-not-present" } as never,
      [0, 0],
    );

    expect(pulls).toBe(2);
  });

  it("skips a retry when a peer already pulled the image", async () => {
    let inspectCalls = 0;
    let pulls = 0;
    const run = vi.fn<DockerCli["run"]>(async (args) => {
      if (args[0] === "image") {
        inspectCalls += 1;
        return {
          exitCode: inspectCalls === 1 ? 1 : 0,
          stderr: inspectCalls === 1 ? "No such image" : "",
          stdout: inspectCalls === 1 ? "" : "sha256:abc",
          stdoutBytes: Buffer.alloc(0),
        };
      }
      pulls += 1;
      return {
        exitCode: 1,
        stderr: "Error response from daemon: unexpected EOF",
        stdout: "",
        stdoutBytes: Buffer.alloc(0),
      };
    });

    await ensureDockerBaseImage(
      {
        run,
        stream: () => {
          throw new Error("unused");
        },
      },
      { image, pullPolicy: "if-not-present" } as never,
      [0, 0],
    );

    expect(pulls).toBe(1);
    expect(inspectCalls).toBe(2);
  });

  it("does not retry permanent registry errors such as manifest unknown", async () => {
    let pulls = 0;
    const run = vi.fn<DockerCli["run"]>(async (args) => {
      if (args[0] === "image") {
        return { exitCode: 1, stderr: "No such image", stdout: "", stdoutBytes: Buffer.alloc(0) };
      }
      pulls += 1;
      return {
        exitCode: 1,
        stderr: "Error response from daemon: manifest unknown",
        stdout: "",
        stdoutBytes: Buffer.alloc(0),
      };
    });

    await expect(
      ensureDockerBaseImage(
        {
          run,
          stream: () => {
            throw new Error("unused");
          },
        },
        { image, pullPolicy: "if-not-present" } as never,
        [0, 0],
      ),
    ).rejects.toThrow(/manifest unknown/);

    expect(pulls).toBe(1);
  });
});

describe("createDockerConnection", () => {
  it("batches writeFiles into a single docker exec call with exact framing for UTF-8, binary, 0-byte, and overwrite entries", async () => {
    const fake = createFakeDockerCli();
    const connection = createDockerConnection({
      cli: fake.cli,
      containerIdentity: "sha256:test-container",
    });

    const binary = new Uint8Array([0, 1, 2, 255, 10, 0]);
    await connection.writeFiles({
      files: [
        { content: Buffer.from("first"), path: "/workspace/a/file.txt" },
        { content: new Uint8Array(0), path: "/workspace/a/empty.txt" },
        { content: binary, path: "/workspace/b/raw.bin" },
        { content: Buffer.from("second"), path: "/workspace/a/file.txt" },
      ],
    });

    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0]!;
    expect(call.args.slice(0, 5)).toEqual(["exec", "-i", "sha256:test-container", "sh", "-c"]);
    const script = call.args[5]!;
    expect(script).toContain("mkdir -p '/workspace/a'");
    expect(script).toContain("mkdir -p '/workspace/b'");
    expect(script).toContain("head -c 5 > '/workspace/a/file.txt'");
    expect(script).toContain(": > '/workspace/a/empty.txt'");
    expect(script).toContain("head -c 6 > '/workspace/b/raw.bin'");
    expect(script).toContain("head -c 6 > '/workspace/a/file.txt'");
    expect(call.stdin).toEqual(
      Buffer.concat([Buffer.from("first"), Buffer.from(binary), Buffer.from("second")]),
    );
  });

  it("splits writeFiles across multiple docker exec calls when script or payload bounds are exceeded", async () => {
    const fake = createFakeDockerCli();
    const connection = createDockerConnection({
      cli: fake.cli,
      containerIdentity: "sha256:test-container",
    });

    const files = Array.from({ length: 1_800 }, (_, i) => ({
      content: Buffer.from("x"),
      path: `/workspace/many-files/subdir-${Math.floor(i / 50)}/item-${String(i).padStart(4, "0")}.txt`,
    }));
    await connection.writeFiles({ files });

    expect(fake.calls.length).toBeGreaterThan(1);
    expect(fake.calls.length).toBeLessThan(10);
  });

  it("protects spawn login-shell exit codes from ~/.bash_logout via exec wrapper", async () => {
    const fake = createFakeDockerCli();
    const connection = createDockerConnection({
      cli: fake.cli,
      containerIdentity: "sha256:test-container",
    });

    await connection.spawn({
      command: "set -e; exit 3",
      env: {},
      workingDirectory: "/workspace",
    });

    const script = fake.calls[0]?.args.at(-1) ?? "";
    expect(script).toContain(loginShellExecArgs("set -e; exit 3")[1]!);
  });

  it("reports deny-all or allow-all from getNetworkPolicy() based on attached container networks", async () => {
    const disconnected = createDockerConnection({
      cli: createFakeDockerCli(() => ({ stdout: "{}" })).cli,
      containerIdentity: "sha256:test-container",
    });
    await expect(disconnected.extensions!.getNetworkPolicy()).resolves.toBe("deny-all");

    const connected = createDockerConnection({
      cli: createFakeDockerCli(() => ({ stdout: '{"bridge":{}}' })).cli,
      containerIdentity: "sha256:test-container",
    });
    await expect(connected.extensions!.getNetworkPolicy()).resolves.toBe("allow-all");
  });
});
