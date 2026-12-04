import { InvalidToolInputError, JSONParseError } from "ai";
import { expect, it } from "vitest";

import { createRejectedToolCallError } from "#execution/tool-port/tool-call-input-errors.js";

const secret = "private-note-token";

it.each([
  ["a parser SyntaxError", new SyntaxError(`Unexpected token in ${secret}`)],
  ["an SDK JSONParseError", new JSONParseError({ text: secret, cause: new Error(secret) })],
])("does not copy raw input from %s", (_, cause) => {
  const rejected = createRejectedToolCallError({
    dynamic: true,
    error: new InvalidToolInputError({ cause, toolInput: secret, toolName: "read_note" }),
    input: secret,
    invalid: true,
    toolCallId: "call-json",
    toolName: "read_note",
    type: "tool-call",
  });

  expect(rejected.error).toHaveProperty("message", "Tool input is not valid JSON.");
});
