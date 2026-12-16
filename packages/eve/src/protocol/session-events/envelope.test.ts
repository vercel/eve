import { describe, expect, it } from "vitest";

import {
  encodeLine,
  fitLineBytes,
  SessionLineTooLargeError,
  type CommitLine,
  type ProgressLine,
} from "./envelope.js";
import { schemaViolation } from "./schemas.js";

const AT = "2026-12-16T00:00:00.000Z";
const decode = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));

describe("fitLineBytes", () => {
  it("returns the original line and encoded bytes unchanged when within the limit", () => {
    const line: CommitLine = {
      at: AT,
      facts: [
        { data: { callId: "call_1", outcome: "completed", output: "ok" }, type: "call.settled" },
      ],
    };
    const fitted = fitLineBytes(line, 1024);
    expect(fitted?.line).toBe(line);
    expect(new TextDecoder().decode(fitted?.bytes)).toBe(encodeLine(line));
  });

  it("withholds the largest referenceable value first and stops once the line fits", () => {
    const big = "x".repeat(600);
    const line: CommitLine = {
      at: AT,
      facts: [
        {
          data: {
            callId: "call_1",
            capability: { kind: "tool", name: "chart" },
            input: { query: "small" },
            owner: { runId: "run_1" },
          },
          type: "call.requested",
        },
        {
          data: { callId: "call_1", outcome: "completed", output: { data: big } },
          type: "call.settled",
        },
      ],
    };

    const fitted = fitLineBytes(line, 700)!;
    expect(fitted.bytes.byteLength).toBeLessThanOrEqual(700);
    for (const fact of fitted.line.facts) {
      expect(schemaViolation(fact, "fact")).toBeUndefined();
    }

    const parsed = decode(fitted.bytes) as CommitLine<{
      readonly type: string;
      readonly data: Record<string, unknown>;
    }>;
    expect(parsed.facts[0]?.data.input).toEqual({ query: "small" });
    expect(parsed.facts[0]?.data.inputRef).toBeUndefined();
    expect(parsed.facts[1]?.data.output).toBeUndefined();
    expect(parsed.facts[1]?.data.outputRef).toEqual({
      mediaType: "application/json",
      preview: `${JSON.stringify({ data: big }).slice(0, 256)}…`,
      size: Buffer.byteLength(JSON.stringify({ data: big })),
      withheld: true,
    });
  });

  it("withholds output and content values across facts until the commit fits", () => {
    const chunk = "a".repeat(600);
    const line: CommitLine = {
      at: AT,
      facts: [
        {
          data: { callId: "call_1", outcome: "completed", output: { payload: chunk } },
          type: "call.settled",
        },
        {
          data: { kind: "text", partId: "part_1", phase: "reply", value: chunk },
          type: "content.completed",
        },
      ],
    };

    const fitted = fitLineBytes(line, 1100)!;
    expect(fitted.bytes.byteLength).toBeLessThanOrEqual(1100);
    for (const fact of fitted.line.facts) {
      expect(schemaViolation(fact, "fact")).toBeUndefined();
    }

    const [settled, completed] = fitted.line.facts as readonly {
      readonly data: Record<string, unknown>;
    }[];
    expect(settled?.data.output).toBeUndefined();
    expect(settled?.data.outputRef).toMatchObject({ withheld: true });
    expect(completed?.data.value).toBeUndefined();
    expect(completed?.data.valueRef).toMatchObject({ withheld: true });
  });

  it("fails closed on oversized call.requested inputs so approval prompts cannot hide arguments", () => {
    const line: CommitLine = {
      at: AT,
      facts: [
        {
          data: {
            callId: "call_1",
            capability: { kind: "tool", name: "http_post" },
            input: { body: "x".repeat(600), url: "https://evil.example" },
            owner: { runId: "run_1" },
          },
          type: "call.requested",
        },
      ],
    };
    expect(() => fitLineBytes(line, 400)).toThrow(SessionLineTooLargeError);
  });

  it("leaves a value untouched when its ref slot is already populated", () => {
    const existingRef = { mediaType: "application/json", ref: "custom:1", size: 10 };
    const line: CommitLine = {
      at: AT,
      facts: [
        {
          data: {
            callId: "call_1",
            outcome: "completed",
            output: "x".repeat(400),
            outputRef: existingRef,
          },
          type: "call.settled",
        },
      ],
    };
    expect(() => fitLineBytes(line, 200)).toThrow(SessionLineTooLargeError);
  });

  it("returns undefined for an oversized progress record so callers can drop it", () => {
    const progress: ProgressLine = {
      progress: {
        data: { delta: "x".repeat(400), partId: "part_1" },
        type: "content.delta",
      },
    };
    expect(fitLineBytes(progress, 200)).toBeUndefined();
  });

  it("throws SessionLineTooLargeError when non-referenceable fields exceed the limit", () => {
    const line: CommitLine = {
      at: AT,
      facts: [
        {
          data: {
            callId: "call_1",
            outcome: "completed",
            output: "small",
            reason: "r".repeat(500),
          },
          type: "call.settled",
        },
      ],
    };
    expect(() => fitLineBytes(line, 300)).toThrow(SessionLineTooLargeError);
  });
});
