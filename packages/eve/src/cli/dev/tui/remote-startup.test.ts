import { describe, expect, it, vi } from "vitest";

import type {
  RemoteAuthCompletion,
  RemoteConnectionController,
  RemoteConnectionSnapshot,
} from "./remote-connection.js";
import { prepareRemoteTuiAccess } from "./remote-startup.js";
import type { SetupFlowInterrupt } from "./setup-flow.js";
import { createFakeSetupFlowRenderer } from "./test/fake-setup-flow-renderer.js";

const snapshot = {
  connection: {
    state: "auth-required",
    challenge: { kind: "vercel-deployment-protection" },
  },
  target: {
    kind: "remote",
    serverUrl: "https://example.test",
    workspaceRoot: "/tmp/weather-agent",
  },
} satisfies RemoteConnectionSnapshot;

function interruptibleRenderer(): {
  renderer: ReturnType<typeof createFakeSetupFlowRenderer>;
  fire: (kind?: SetupFlowInterrupt) => void;
  disposed: () => boolean;
} {
  const handles: { fire: (kind: SetupFlowInterrupt) => void; disposed: boolean }[] = [];
  const renderer = createFakeSetupFlowRenderer({
    waitForInterrupt: () => {
      let fire!: (kind: SetupFlowInterrupt) => void;
      const handle = { fire: (kind: SetupFlowInterrupt) => fire(kind), disposed: false };
      handles.push(handle);
      return {
        promise: new Promise<SetupFlowInterrupt>((resolve) => {
          fire = resolve;
        }),
        dispose: () => {
          handle.disposed = true;
        },
      };
    },
  });
  return {
    renderer,
    fire: (kind = "escape") => handles.at(-1)?.fire(kind),
    disposed: () => handles.length > 0 && handles.every((handle) => handle.disposed),
  };
}

function controller(
  authenticate: RemoteConnectionController["authenticate"],
): RemoteConnectionController {
  return {
    current: () => snapshot,
    check: async () => snapshot.connection,
    authenticate,
    reportFailure: () => snapshot.connection,
    dispose: () => {},
  };
}

describe("prepareRemoteTuiAccess", () => {
  it("aborts deployment access on Escape instead of leaving it running", async () => {
    const { renderer, fire, disposed } = interruptibleRenderer();
    let signal: AbortSignal | undefined;
    const authenticate = vi.fn<RemoteConnectionController["authenticate"]>(
      async (_prepare, abortSignal) => {
        signal = abortSignal;
        await new Promise<void>((resolve) => {
          abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { kind: "cancelled", completedMutations: [] };
      },
    );

    const result = prepareRemoteTuiAccess({ connection: controller(authenticate), renderer });
    await Promise.resolve();
    fire("escape");

    await expect(result).resolves.toEqual({ kind: "cancelled", completedMutations: [] });
    expect(signal?.aborted).toBe(true);
    expect(disposed()).toBe(true);
  });

  it("returns the settled authentication result", async () => {
    const { renderer, disposed } = interruptibleRenderer();
    const authenticate = vi.fn<RemoteConnectionController["authenticate"]>(
      async () => ({ kind: "authenticated" }) satisfies RemoteAuthCompletion,
    );

    await expect(
      prepareRemoteTuiAccess({ connection: controller(authenticate), renderer }),
    ).resolves.toEqual({ kind: "authenticated" });
    expect(disposed()).toBe(true);
  });
});
