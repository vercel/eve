export type SetupFlowTone = "info" | "success" | "warning" | "error";

export interface SetupFlowContent {
  headline: string;
  facts: readonly { label: string; value: string }[];
}

export type SetupFlowInterrupt = "escape" | "ctrl-c";

export interface SetupFlowRenderer {
  begin(title: string): void;
  end(options?: { preserveDiagnostics?: boolean }): void;
  setStatus(status: string | undefined): void;
  renderLine(text: string, tone: SetupFlowTone): void;
  replaceContent?(content?: SetupFlowContent): void;
  renderOutput(text: string): void;
  prompterStreams(): {
    input: unknown;
    output: unknown;
    onPromptStateChange?: (active: boolean) => void;
  };
  withInheritedStdio<T>(task: () => Promise<T>): Promise<T>;
  withExclusiveTerminal?<T>(task: () => Promise<T>): Promise<T>;
  waitForInterrupt(): {
    promise: Promise<SetupFlowInterrupt>;
    dispose(): void;
  };
}
