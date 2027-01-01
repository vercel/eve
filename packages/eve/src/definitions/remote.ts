import type { ContextReader } from "#context/key.js";
import {
  captureDynamicSlotBinding,
  type DynamicSlotBinding,
} from "#definitions/restore-dynamic.js";

export type DynamicRemoteBinding = DynamicSlotBinding;

export function bindingOf(ctx: ContextReader, nodeId: string): DynamicRemoteBinding {
  return captureDynamicSlotBinding(ctx, `subagent:${nodeId}`);
}
