import type { SetupFlowRenderer } from "#cli/dev/tui/setup/setup-flow.js";

export function createFakeSetupFlowRenderer(
  overrides: Partial<SetupFlowRenderer> = {},
): SetupFlowRenderer {
  return {
    begin: () => {},
    end: () => {},
    readSelect: async () => undefined,
    readEditableSelect: async () => undefined,
    readText: async () => undefined,
    readAcknowledge: async () => {},
    readChoice: () => ({ choice: Promise.resolve(undefined), close: () => {} }),
    setStatus: () => {},
    renderLine: () => {},
    renderOutput: () => {},
    waitForInterrupt: () => ({
      promise: new Promise<"escape" | "ctrl-c">(() => {}),
      dispose: () => {},
    }),
    ...overrides,
  };
}
