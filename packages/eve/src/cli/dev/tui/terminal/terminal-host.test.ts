import { describe, expect, it } from "vitest";

import { MockScreen, MockUserInput } from "#testing/tui/mock-terminal.js";

import { TerminalHost } from "./terminal-host.js";

describe("TerminalHost key-mode stack", () => {
  it("dispatches keys to the top consumer and restores the underlying consumer on release", () => {
    const input = new MockUserInput();
    const output = new MockScreen({ columns: 80, rows: 24 });
    const host = new TerminalHost(input, output, {
      onPaint: () => {},
      onKey: () => {},
    });
    const received: string[] = [];

    const base = host.pushKeyConsumer((key) => {
      if (key.type === "text") received.push(`base:${key.value}`);
    });
    input.type("a");

    const modal = host.pushKeyConsumer((key) => {
      if (key.type === "text") received.push(`modal:${key.value}`);
    });
    input.type("b");

    modal.release();
    modal.release();
    input.type("c");

    base.release();
    input.type("d");

    expect(received).toEqual(["base:a", "modal:b", "base:c"]);
    expect(host.keyConsumerDepth).toBe(0);
    expect(host.activeKeyConsumer).toBeUndefined();
  });

  it("removes consumers by token identity even when released out of order", () => {
    const input = new MockUserInput();
    const output = new MockScreen({ columns: 80, rows: 24 });
    const host = new TerminalHost(input, output, {
      onPaint: () => {},
      onKey: () => {},
    });
    const received: string[] = [];

    const first = host.pushKeyConsumer((key) => {
      if (key.type === "text") received.push(`first:${key.value}`);
    });
    const second = host.pushKeyConsumer((key) => {
      if (key.type === "text") received.push(`second:${key.value}`);
    });

    first.release();
    input.type("x");
    expect(host.keyConsumerDepth).toBe(1);

    second.release();
    input.type("y");
    expect(received).toEqual(["second:x"]);
    expect(host.keyConsumerDepth).toBe(0);
  });
});
