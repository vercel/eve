import type { JsonValue } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";

export type AgentTurnResult =
  | {
      readonly kind: "succeeded";
      readonly output: JsonValue;
    }
  | {
      readonly kind: "failed";
      readonly error: JsonValue;
    }
  | {
      readonly kind: "cancelled";
    };

export type AgentTurnOutcome =
  | {
      readonly kind: "parked";
      readonly result: AgentTurnResult;
      readonly usageDelta: TokenUsage;
    }
  | {
      readonly kind: "terminal";
      readonly result: AgentTurnResult;
      readonly usageDelta: TokenUsage;
    };
