import { expect, it } from "vitest";

import { shellQuote } from "./shell-quote.js";

it.each([
  ["", "''"],
  ["  two\twords\n", "'  two\twords\n'"],
  ["can't", "'can'\\''t'"],
  ["''", "''\\'''\\'''"],
  [
    '"$HOME" $(printf x) `printf y` * ? ; & | < > # \\ café',
    "'\"$HOME\" $(printf x) `printf y` * ? ; & | < > # \\ café'",
  ],
])("quotes %j as one literal shell argument", (value, expected) => {
  expect(shellQuote(value)).toBe(expected);
});
