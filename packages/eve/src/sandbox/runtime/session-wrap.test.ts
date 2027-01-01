import { describe, expect, it } from "vitest";

import { boundSandboxOf, sandboxOf } from "#context/build-callback-context.js";
import { SandboxKey, SessionKey } from "#context/keys.js";
import { bindSandboxAbortSignal } from "#sandbox/runtime/abort-bound-session.js";
import {
  getSessionJobsRoot,
  getSessionSkillsRoot,
  withSessionFastPaths,
} from "#sandbox/runtime/internal-shell.js";
import { createLoggingSandboxSession } from "#sandbox/runtime/logging-session.js";
import { wrapSandboxSession } from "#sandbox/runtime/session-wrap.js";
import type { SandboxAccess, SandboxSession } from "#shared/sandbox-session.js";

class PrivateClassSandbox implements SandboxSession {
  #secret = "private-ok";
  readonly id = "cls-1";

  get secret(): string {
    return this.#secret;
  }

  async run() {
    return { exitCode: 0, stderr: "", stdout: this.#secret };
  }
  async spawn(): Promise<never> {
    throw new Error("unused");
  }
  async readFile() {
    return null;
  }
  async readBinaryFile() {
    return new Uint8Array();
  }
  async readTextFile() {
    return this.#secret;
  }
  async writeFile() {}
  async writeBinaryFile() {}
  async writeTextFile() {}
  async writeFiles() {}
  async removePath() {}
  resolvePath(path: string) {
    return path;
  }
}

describe("wrapSandboxSession and WeakMap cache stability", () => {
  it("preserves private fields, getters, instanceof, and fast paths across composed wrappers", async () => {
    const raw = withSessionFastPaths(new PrivateClassSandbox(), {
      jobsRoot: "/jobs",
      skillsRoot: "/skills",
    });
    const controller = new AbortController();
    const wrapped = createLoggingSandboxSession({
      session: bindSandboxAbortSignal(
        wrapSandboxSession(raw, { extraFlag: true }),
        controller.signal,
      ),
    });

    expect(wrapped instanceof PrivateClassSandbox).toBe(true);
    if (wrapped instanceof PrivateClassSandbox) {
      expect(wrapped.secret).toBe("private-ok");
    }
    expect((await wrapped.run({ command: "echo hi" })).stdout).toBe("private-ok");
    expect(await wrapped.readTextFile({ path: "/x" })).toBe("private-ok");
    expect(getSessionJobsRoot(wrapped)).toBe("/jobs");
    expect(getSessionSkillsRoot(wrapped)).toBe("/skills");
  });

  it("caches wrapped sandbox sessions so WeakMap caches hit across repeated ctx.getSandbox() calls", async () => {
    const raw = new PrivateClassSandbox();
    const access: SandboxAccess = {
      captureState: async () => ({}) as never,
      delete: async () => {},
      environment: undefined,
      get: async () => raw,
      open: async () => raw,
      prepare: async () => {},
      stop: async () => {},
    };
    const store = new Map<unknown, unknown>([
      [SandboxKey, access],
      [SessionKey, { id: "s1" }],
    ]);
    const reader = { get: <T>(key: unknown) => store.get(key) as T };

    const getSandbox = sandboxOf(reader);
    const first = await getSandbox();
    const second = await getSandbox();
    expect(first).toBe(second);

    const cache = new WeakMap<object, string>();
    cache.set(first, "cached-entry");
    expect(cache.get(second)).toBe("cached-entry");

    const controller = new AbortController();
    const bound = boundSandboxOf(reader, controller.signal)!;
    const boundA = await bound();
    const boundB = await bound();
    expect(boundA).toBe(boundB);
  });

  it("supports frozen plain and class SandboxSession instances with overridden methods", async () => {
    const frozenPlain: SandboxSession = Object.freeze({
      readBinaryFile: async () => new Uint8Array(),
      readFile: async () => null,
      readTextFile: async () => "plain-ok",
      removePath: async () => {},
      resolvePath: (path: string) => path,
      run: async () => ({ exitCode: 0, stderr: "", stdout: "plain-run" }),
      spawn: async (): Promise<never> => {
        throw new Error("unused");
      },
      writeBinaryFile: async () => {},
      writeFile: async () => {},
      writeFiles: async () => {},
      writeTextFile: async () => {},
    });
    const controller = new AbortController();
    const wrappedPlain = createLoggingSandboxSession({
      session: bindSandboxAbortSignal(frozenPlain, controller.signal),
    });
    expect((await wrappedPlain.run({ command: "echo hi" })).stdout).toBe("plain-run");
    expect(await wrappedPlain.readTextFile({ path: "/x" })).toBe("plain-ok");
    expect(wrappedPlain.resolvePath("/a")).toBe("/a");

    const frozenClass = Object.freeze(new PrivateClassSandbox());
    const wrappedClass = createLoggingSandboxSession({
      session: bindSandboxAbortSignal(frozenClass, controller.signal),
    });
    expect(wrappedClass instanceof PrivateClassSandbox).toBe(true);
    expect((await wrappedClass.run({ command: "echo hi" })).stdout).toBe("private-ok");
  });
});
