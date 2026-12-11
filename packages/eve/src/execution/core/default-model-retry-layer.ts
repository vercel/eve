import type { AfterModelRetry } from "#kernel/after-model.js";
import type { HarnessDefinition } from "#shared/harness-definition.js";

export const DefaultModelRetryLayer = Symbol.for("eve.harness.next.default-retry-layer");

export type ModelRetryDefinition = HarnessDefinition & {
  readonly [DefaultModelRetryLayer]?: {
    readonly reason: AfterModelRetry;
    readonly notice: string;
    readonly anchorNotice?: true;
  };
};
