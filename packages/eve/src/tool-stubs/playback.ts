import { isObject } from "#shared/guards.js";
import { createStubValidator } from "#tool-stubs/schema.js";
import type { StubCall, StubResult, ToolStub } from "#tool-stubs/types.js";
import { JsonSchemaValidationLimitError } from "#tools/json-schema-validator.js";

export interface StubPlaybackSnapshot {
  readonly positions: Readonly<Record<string, number>>;
  readonly results: Readonly<Record<string, StubResult>>;
}

export class StubPlayback {
  private readonly rules;
  private readonly results = new Map<string, StubResult>();
  private readonly positions = new Map<string, number>();

  constructor(rules: readonly ToolStub[], snapshot?: StubPlaybackSnapshot) {
    this.rules = rules.map((rule) => ({
      ...rule,
      constraints: Object.entries(rule.match ?? {}).map(([property, schema]) => {
        try {
          return { property, validator: createStubValidator(schema) };
        } catch (cause) {
          throw new Error(
            `Could not create validator for matcher "${property}" in tool stub "${rule.id}".`,
            {
              cause,
            },
          );
        }
      }),
    }));
    if (snapshot !== undefined) {
      for (const [ruleId, pos] of Object.entries(snapshot.positions)) {
        if (typeof pos === "number" && Number.isFinite(pos) && pos >= 0) {
          this.positions.set(ruleId, pos);
        }
      }
      for (const [callId, result] of Object.entries(snapshot.results)) {
        this.results.set(callId, result);
      }
    }
  }

  snapshot(): StubPlaybackSnapshot {
    return {
      positions: Object.fromEntries(this.positions),
      results: Object.fromEntries(this.results),
    };
  }

  get matchedRuleCount(): number {
    return this.positions.size;
  }

  call(call: StubCall): StubResult {
    const recorded = this.results.get(call.callId);
    if (recorded !== undefined) return recorded;
    if (this.results.size >= 10_000)
      return {
        kind: "error",
        error: "Tool stub session exceeded 10,000 calls. Start a new eval session.",
      };
    const candidates = this.rules.filter((rule) => rule.tool === call.tool);
    if (call.persistent && candidates.some((rule) => rule.constraints.length > 0)) {
      return this.record(call, {
        kind: "error",
        error: `Persistent tool "${call.tool}" requires an unconditional stub.`,
      });
    }
    const input = isObject(call.input) ? call.input : undefined;
    for (const candidate of candidates) {
      if (
        candidate.constraints.length > 0 &&
        (input === undefined ||
          candidate.constraints.some(({ property }) => !Object.hasOwn(input, property)))
      ) {
        continue;
      }
      let matched = true;
      let limitError: string | undefined;
      for (const { property, validator } of candidate.constraints) {
        try {
          if (!validator.validate(input![property]).valid) {
            matched = false;
            break;
          }
        } catch (error) {
          if (error instanceof JsonSchemaValidationLimitError) {
            limitError ??= `Tool stub "${candidate.id}" matcher "${property}" could not evaluate input for tool "${call.tool}": ${error.message}`;
            continue;
          }
          throw error;
        }
      }
      if (!matched) continue;
      if (limitError !== undefined) {
        return this.record(call, { kind: "error", error: limitError });
      }
      const outcomes = candidate.outcomes ?? [candidate.outcome!];
      const position = Math.min(this.positions.get(candidate.id) ?? 0, outcomes.length - 1);
      this.positions.set(candidate.id, position + 1);
      return this.record(call, {
        kind: "stub",
        ruleId: candidate.id,
        position,
        outcome: outcomes[position]!,
      });
    }
    return this.record(call, { kind: "real" });
  }

  private record(call: StubCall, result: StubResult): StubResult {
    this.results.set(call.callId, result);
    return result;
  }

  fail(callId: string, error: string): StubResult {
    return this.results.get(callId)?.kind === "stub" ? { kind: "error", error } : { kind: "real" };
  }
}
