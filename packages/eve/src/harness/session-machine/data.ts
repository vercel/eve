import type { SessionPublication } from "#harness/types.js";
import type { JsonValue, Scope } from "#protocol/session-events/envelope.js";
import {
  validateCustomDataPayload,
  type EmitDataOptions,
} from "#protocol/session-events/families/data.js";
import { commitOf } from "./commit.js";

export interface CustomDataPublication {
  readonly kind: string;
  readonly value: JsonValue;
  readonly options?: EmitDataOptions;
  readonly scope?: Scope;
}

function normalizeScope(scope: Scope | undefined): Scope | undefined {
  if (scope === undefined) return undefined;
  const normalized: {
    turnId?: string;
    taskId?: string;
    runId?: string;
    changeId?: string;
  } = {};
  if (scope.turnId !== undefined) normalized.turnId = scope.turnId;
  if (scope.taskId !== undefined) normalized.taskId = scope.taskId;
  if (scope.runId !== undefined) normalized.runId = scope.runId;
  if (scope.changeId !== undefined) normalized.changeId = scope.changeId;
  return Object.keys(normalized).length === 0 ? undefined : normalized;
}

export function buildDataPublication(input: CustomDataPublication): SessionPublication {
  const data = validateCustomDataPayload(input.kind, input.value, input.options);
  const scope = normalizeScope(input.scope);
  if (input.options?.transient === true) {
    return {
      type: "data.progress",
      ...(scope !== undefined && { scope }),
      data,
    };
  }
  return commitOf([
    {
      type: "data.emitted",
      ...(scope !== undefined && { scope }),
      data,
    },
  ]);
}
