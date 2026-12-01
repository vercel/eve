import type { SetupFlowRenderer } from "../setup-flow.js";

export function createFakeSetupFlowRenderer(
  overrides: Partial<SetupFlowRenderer> = {},
): SetupFlowRenderer {
  return {
    begin: () => {},
    end: () => {},
    setStatus: () => {},
    renderLine: () => {},
    replaceContent: () => {},
    renderOutput: () => {},
    prompterStreams: () => ({ input: undefined, output: undefined }),
    withInheritedStdio: (task) => task(),
    withExclusiveTerminal: (task) => task(),
    waitForInterrupt: () => ({ promise: new Promise(() => {}), dispose: () => {} }),
    ...overrides,
  };
}
