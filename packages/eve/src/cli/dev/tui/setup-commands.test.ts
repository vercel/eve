import { Writable } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { createFakePrompter } from "#internal/testing/fake-prompter.js";
import type { RegistrySessionResult } from "#setup/flows/registry-session.js";
import { WizardCancelledError } from "#setup/step.js";

import {
  runTuiSetupCommand,
  type TuiSetupCommandInput,
  type TuiSetupFlows,
} from "./setup-commands.js";
import type { SetupFlowRenderer, SetupFlowInterrupt } from "./setup-flow.js";
import { createFakeSetupFlowRenderer } from "./test/fake-setup-flow-renderer.js";

const APP_ROOT = "/tmp/weather-agent";

const sink = new Writable({
  write(_chunk, _encoding, callback) {
    callback();
  },
});

function interruptibleRenderer(): {
  renderer: SetupFlowRenderer;
  fire: (kind?: SetupFlowInterrupt) => void;
  disposed: () => boolean;
} {
  const handles: { fire: (kind: SetupFlowInterrupt) => void; disposed: boolean }[] = [];
  const renderer = createFakeSetupFlowRenderer({
    prompterStreams: () => ({ input: undefined, output: sink }),
    waitForInterrupt: () => {
      let fire!: (kind: SetupFlowInterrupt) => void;
      const handle = {
        fire: (kind: SetupFlowInterrupt) => fire(kind),
        disposed: false,
      };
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
    disposed: () => handles.every((handle) => handle.disposed),
  };
}

function registryResult(overrides: Partial<RegistrySessionResult> = {}) {
  return { kind: "done" as const, result: { outcomes: [], ...overrides } };
}

function fakeFlows(overrides: Partial<TuiSetupFlows> = {}): TuiSetupFlows {
  return {
    runInstallVercelCliFlow: vi.fn<TuiSetupFlows["runInstallVercelCliFlow"]>(async () => ({
      kind: "installed",
    })),
    runRegistryFlow: vi.fn<TuiSetupFlows["runRegistryFlow"]>(async () => registryResult()),
    runDeployFlow: vi.fn<TuiSetupFlows["runDeployFlow"]>(async () => ({
      kind: "deployed",
      productionUrl: "https://my-agent.vercel.app",
    })),
    ...overrides,
  };
}

function run(input: {
  flows: TuiSetupFlows;
  renderer?: SetupFlowRenderer;
  useDefaultPrompter?: boolean;
  withExclusiveTerminal?: TuiSetupCommandInput["withExclusiveTerminal"];
  initialRegistryAddress?: string;
}) {
  const fake = createFakePrompter();
  const commandInput: TuiSetupCommandInput = {
    command: "add",
    appRoot: APP_ROOT,
    renderer: input.renderer ?? createFakeSetupFlowRenderer(),
    flows: input.flows,
  };
  if (input.initialRegistryAddress !== undefined) {
    commandInput.initialRegistryAddress = input.initialRegistryAddress;
  }
  if (input.useDefaultPrompter !== true) commandInput.createPrompter = () => fake.prompter;
  if (input.withExclusiveTerminal !== undefined) {
    commandInput.withExclusiveTerminal = input.withExclusiveTerminal;
  }
  return runTuiSetupCommand(commandInput);
}

function pendingUntilAborted(signal?: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

describe("runTuiSetupCommand", () => {
  it("arms the interrupt trap before the flow starts", async () => {
    const calls: string[] = [];
    const renderer = createFakeSetupFlowRenderer({
      waitForInterrupt: () => {
        calls.push("interrupt");
        return { promise: new Promise<never>(() => {}), dispose: () => {} };
      },
    });
    const flows = fakeFlows({
      runRegistryFlow: vi.fn<TuiSetupFlows["runRegistryFlow"]>(async () => {
        calls.push("flow");
        return registryResult();
      }),
    });

    await run({ flows, renderer });

    expect(calls).toEqual(["interrupt", "flow"]);
  });

  it("limits an Escape interrupt to the active registry item", async () => {
    const { renderer, fire, disposed } = interruptibleRenderer();
    const flows = fakeFlows({
      runRegistryFlow: vi.fn<TuiSetupFlows["runRegistryFlow"]>(async ({ runItem }) => {
        await expect(runItem?.(pendingUntilAborted)).rejects.toBeInstanceOf(WizardCancelledError);
        return registryResult({ outcomes: [{ kind: "cancelled", title: "channel/slack" }] });
      }),
    });

    const result = run({ flows, renderer });
    fire("escape");

    await expect(result).resolves.toEqual({
      message: "",
      summary: "channel/slack not added",
      cancelled: true,
      preserveFlowDiagnostics: false,
    });
    expect(disposed()).toBe(true);
  });

  it("cancels the whole add command on Ctrl-C during an installation", async () => {
    const { renderer, fire } = interruptibleRenderer();
    const flows = fakeFlows({
      runRegistryFlow: vi.fn<TuiSetupFlows["runRegistryFlow"]>(async ({ runItem, signal }) => {
        await expect(runItem?.(pendingUntilAborted)).rejects.toBeInstanceOf(WizardCancelledError);
        signal?.throwIfAborted();
        return registryResult();
      }),
    });

    const result = run({ flows, renderer });
    fire("ctrl-c");

    await expect(result).resolves.toEqual({
      message: "",
      cancelled: true,
      preserveFlowDiagnostics: false,
    });
  });

  it("cancels add while non-item work is in progress", async () => {
    const { renderer, fire } = interruptibleRenderer();
    const flows = fakeFlows({
      runRegistryFlow: vi.fn<TuiSetupFlows["runRegistryFlow"]>(({ signal }) =>
        pendingUntilAborted(signal),
      ),
    });

    const result = run({ flows, renderer });
    fire("escape");

    await expect(result).resolves.toEqual({
      message: "",
      cancelled: true,
      preserveFlowDiagnostics: false,
    });
  });

  it("suspends the runtime while local registry items install", async () => {
    const calls: string[] = [];
    const flows = fakeFlows({
      runRegistryFlow: vi.fn<TuiSetupFlows["runRegistryFlow"]>(async (input) => {
        await input.prompter.withExclusiveTerminal?.(async () => {
          calls.push("install");
        });
        return registryResult();
      }),
    });
    const withExclusiveTerminal = async <T>(task: () => Promise<T>): Promise<T> => {
      calls.push("suspend");
      try {
        return await task();
      } finally {
        calls.push("resume");
      }
    };

    await run({ flows, useDefaultPrompter: true, withExclusiveTerminal });

    expect(calls).toEqual(["suspend", "install", "resume"]);
  });

  it("collects warnings the shared prompter prints during add", async () => {
    const flows = fakeFlows({
      runRegistryFlow: vi.fn<TuiSetupFlows["runRegistryFlow"]>(async (input) => {
        input.prompter.log.warning("The Slack app needs review.");
        input.prompter.note("Region mismatch.", "Warning", { tone: "warning" });
        return registryResult({
          outcomes: [{ kind: "installed", title: "channel/slack", facts: [], output: [] }],
        });
      }),
    });

    const outcome = await run({ flows, useDefaultPrompter: true });

    expect(outcome.message).toContain("⚠ The Slack app needs review.");
    expect(outcome.message).toContain("⚠ Region mismatch.");
  });
});
