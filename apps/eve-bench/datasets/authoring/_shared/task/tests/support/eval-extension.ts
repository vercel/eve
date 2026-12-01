import type { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { importProjectEve } from "./eval-harness.ts";

export function extensionEval(packageName: string) {
  /** The agent's mount of the package, wherever the agent put it and whatever it named it. */
  function mount(): { file: string; namespace: string } {
    const root = "agent/extensions";
    const candidates = existsSync(root)
      ? readdirSync(root, { withFileTypes: true }).flatMap((entry) =>
          entry.isDirectory()
            ? [{ file: join(root, entry.name, "extension.ts"), namespace: entry.name }]
            : entry.name.endsWith(".ts")
              ? [{ file: join(root, entry.name), namespace: entry.name.slice(0, -3) }]
              : [],
        )
      : [];
    const found = candidates.find(
      ({ file }) =>
        existsSync(file) &&
        new RegExp(`from\\s+["']${packageName}["']`).test(readFileSync(file, "utf8")),
    );
    if (found === undefined) throw new Error(`The agent does not mount ${packageName}.`);
    return found;
  }

  function mountFile(): string {
    return mount().file;
  }

  /** A tool's name in this agent: the mount's namespace, then the package's own name. */
  function mounted(tool: string): string {
    return `${mount().namespace}__${tool}`;
  }

  return { mount, mountFile, mounted };
}

// oxlint-disable-next-line typescript/no-explicit-any -- eve's JSON output is untyped here.
export function eveInfo(): any {
  return JSON.parse(
    execFileSync("npx", ["eve", "info", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    }),
  );
}

/** The person who approves calls in the grader, as eve hands them to an approved call. */
const graderApprover = {
  authenticator: "grader",
  issuer: "grader",
  principalId: "approver-1",
  principalType: "user",
  subject: "approver-1",
  attributes: {},
  getToken: async () => {
    throw new Error("The grader has no provider tokens.");
  },
};

/** The session eve hands tools and approval policies: one conversation, in its first turn. */
export const graderSession = {
  id: "session-1",
  auth: { current: null, initiator: null },
  turn: { id: "turn-1", sequence: 0 },
};

/**
 * Runs a tool call the way eve does: with a call context, inside a session whose state the
 * tools can read and write. Pass the same session to calls that belong to one conversation.
 */
// oxlint-disable-next-line typescript/no-explicit-any -- graded modules are untyped.
export async function runTool(
  tool: any,
  input: unknown,
  session = new SessionState(),
): Promise<unknown> {
  const parsed = tool.inputSchema?.parse ? tool.inputSchema.parse(input) : input;
  const call: Record<string, unknown> = {
    abortSignal: new AbortController().signal,
    callId: `call-${Math.random().toString(36).slice(2)}`,
    toolName: "graded",
    messages: [],
    channel: { kind: "eve" },
    // eve passes the session with every call; a tool may read its ID or the current turn.
    session: graderSession,
  };
  // eve only runs a tool that asks for approval once a person approves, and tells the call who
  // did. A tool may check it as a second guard.
  if (tool.approval !== undefined) call.approval = { responder: graderApprover };
  return (await sessionStorage()).run({ context: session }, () => tool.execute(parsed, call));
}

/**
 * The process-wide storage eve keeps its session context in, shared by every eve copy. eve
 * creates it when its context module loads, and `eve/tools` and `eve/extension` don't load
 * that module, so a solution that never imports `eve/context` would leave it missing. Load
 * it from the project's eve first.
 */
export async function sessionStorage(): Promise<AsyncLocalStorage<{ context: SessionState }>> {
  await importProjectEve("./context");
  const key = Symbol.for("eve.context-storage");
  const global = globalThis as Record<
    symbol,
    AsyncLocalStorage<{ context: SessionState }> | undefined
  >;
  const storage = global[key];
  if (!storage) throw new Error("eve context storage is missing after loading eve/context.");
  return storage;
}

/** A session's context values, as `defineState` reads and writes them. */
export class SessionState {
  private readonly values = new Map<string, unknown>();
  get(key: { name: string }) {
    return this.values.get(key.name);
  }
  require(key: { name: string }) {
    if (!this.values.has(key.name)) throw new Error(`Context key "${key.name}" is not set.`);
    return this.values.get(key.name);
  }
  has(key: { name: string }) {
    return this.values.has(key.name);
  }
  set(key: { name: string }, value: unknown) {
    const next = typeof value === "function" ? value(this.values.get(key.name)) : value;
    this.values.set(key.name, next);
    return next;
  }
  ensure(key: { name: string }, create: () => unknown) {
    return this.has(key) ? this.values.get(key.name) : this.set(key, create());
  }
  delete(key: { name: string }) {
    return this.values.delete(key.name);
  }
  setVirtualContext(key: { name: string }, value: unknown) {
    this.values.set(key.name, value);
  }
  *entries() {}
}
