import { ContextContainer } from "#context/container.js";
import { SandboxKey } from "#context/keys.js";
import {
  toolModelOutputContext,
  type ToolModelOutputContextOptions,
} from "#execution/tool-port/tool-model-output.js";
import type { SandboxAccess } from "#sandbox/state.js";

export interface ToolOutputContextOptions extends ToolModelOutputContextOptions {
  readonly sandbox?: SandboxAccess;
}

export function toolCallContext(options: ToolOutputContextOptions = {}): ContextContainer {
  const ctx = new ContextContainer();
  if (options.sandbox !== undefined) ctx.setVirtualContext(SandboxKey, options.sandbox);
  return ctx;
}

export function toolOutputContext(
  toolName: string,
  callId: string,
  options: ToolOutputContextOptions = {},
): ReturnType<typeof toolModelOutputContext> {
  const { sandbox, ...contextOptions } = options;
  const ctx = new ContextContainer();
  if (sandbox !== undefined) ctx.setVirtualContext(SandboxKey, sandbox);
  return toolModelOutputContext(ctx, toolName, callId, contextOptions);
}
