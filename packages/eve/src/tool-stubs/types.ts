import type { ToolStubOutcome } from "#shared/tool-stubs.js";

export type { StubScope, ToolStub, ToolStubOutcome } from "#shared/tool-stubs.js";

export interface StubCall {
  readonly callId: string;
  readonly tool: string;
  readonly input: unknown;
  readonly persistent?: boolean;
}

export type StubResult =
  | { readonly kind: "real" }
  | { readonly kind: "error"; readonly error: string }
  | {
      readonly kind: "stub";
      readonly ruleId: string;
      readonly position: number;
      readonly outcome: ToolStubOutcome;
    };

export { STUB_CONTEXT_KEY } from "#context/key-names.js";
export const STUB_MATCHES_NAMESPACE = "eve.tool-stubs.matches";
export const STUB_FAILURE_NAMESPACE = "eve.tool-stubs.failure";
export const stubResponseNamespace = (callId: string): string => `eve.tool-stubs.${callId}`;
