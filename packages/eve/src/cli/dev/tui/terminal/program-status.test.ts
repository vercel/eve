import { describe, expect, it } from "vitest";

import {
  formatProgramStatus,
  ProgramStatusReporter,
  supportsProgramStatus,
} from "./program-status.js";

describe("formatProgramStatus", () => {
  it("formats states with app=eve and ST terminator", () => {
    expect(formatProgramStatus({ state: "idle" })).toBe("\x1b]7501;state=idle:app=eve\x1b\\");
    expect(formatProgramStatus({ state: "working", msg: "Thinking" })).toBe(
      `\x1b]7501;state=working:app=eve:msg=${Buffer.from("Thinking", "utf8").toString("base64")}\x1b\\`,
    );
    expect(
      formatProgramStatus({
        state: "blocked",
        kind: "permission",
        msg: "Approve bash?",
      }),
    ).toBe(
      `\x1b]7501;state=blocked:app=eve:kind=permission:msg=${Buffer.from("Approve bash?", "utf8").toString("base64")}\x1b\\`,
    );
    expect(formatProgramStatus({ state: "clear" })).toBe("\x1b]7501;state=clear\x1b\\");
  });

  it("ignores kind when state is not blocked", () => {
    expect(formatProgramStatus({ state: "working", kind: "permission" })).toBe(
      "\x1b]7501;state=working:app=eve\x1b\\",
    );
  });

  it("strips ANSI and control characters, flattens whitespace, and bounds UTF-8 msg bytes", () => {
    const seq = formatProgramStatus({
      state: "error",
      msg: "\x1b[31mline1\x1b[0m\n\t\x00line2\x7f\u009b",
    });
    const encoded = seq.match(/msg=([A-Za-z0-9+/=]+)/u)?.[1];
    expect(Buffer.from(encoded!, "base64").toString("utf8")).toBe("line1 line2");

    const longSeq = formatProgramStatus({
      state: "working",
      msg: "界".repeat(200),
    });
    const longEncoded = longSeq.match(/msg=([A-Za-z0-9+/=]+)/u)?.[1];
    const decoded = Buffer.from(longEncoded!, "base64").toString("utf8");
    expect(Buffer.byteLength(decoded, "utf8")).toBeLessThanOrEqual(256);
    expect(decoded.endsWith("\ufffd")).toBe(false);
  });

  it("omits msg when sanitization leaves it empty", () => {
    expect(formatProgramStatus({ state: "done", msg: "\n\t\x00  " })).toBe(
      "\x1b]7501;state=done:app=eve\x1b\\",
    );
  });
});

describe("supportsProgramStatus", () => {
  it("suppresses emission on dumb terminals and VTE < 0.54", () => {
    expect(supportsProgramStatus({ TERM: "xterm-256color" })).toBe(true);
    expect(supportsProgramStatus({ TERM: "xterm-rex" })).toBe(true);
    expect(supportsProgramStatus({ TERM: "dumb" })).toBe(false);
    expect(supportsProgramStatus({ VTE_VERSION: "5200" })).toBe(false);
    expect(supportsProgramStatus({ VTE_VERSION: "7900" })).toBe(true);
  });
});

describe("ProgramStatusReporter", () => {
  it("deduplicates unchanged reports and emits clear only after reporting", () => {
    const written: string[] = [];
    const reporter = new ProgramStatusReporter((chunk) => written.push(chunk), true);

    reporter.clear();
    expect(written).toEqual([]);

    reporter.report({ state: "working", msg: "Thinking" });
    reporter.report({ state: "working", msg: "Thinking" });
    reporter.report({ state: "done" });
    reporter.clear();
    reporter.clear();

    expect(written).toEqual([
      formatProgramStatus({ state: "working", msg: "Thinking" }),
      formatProgramStatus({ state: "done" }),
      formatProgramStatus({ state: "clear" }),
    ]);
  });

  it("writes nothing when disabled", () => {
    const written: string[] = [];
    const reporter = new ProgramStatusReporter((chunk) => written.push(chunk), false);
    reporter.report({ state: "working" });
    reporter.clear();
    expect(written).toEqual([]);
  });
});
