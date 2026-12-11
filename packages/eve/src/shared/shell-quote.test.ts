import { expect, it } from "vitest";

import { shellQuote } from "#shared/shell-quote.js";

it.each([
  { value: "", quoted: "''" },
  { value: "a b\tc\nd", quoted: "'a b\tc\nd'" },
  { value: "'a''b'", quoted: String.raw`''\''a'\'''\''b'\'''` },
  { value: '"雪" $HOME `name` \\ *.txt', quoted: "'\"雪\" $HOME `name` \\ *.txt'" },
])("quotes $value as one literal POSIX shell word", ({ value, quoted }) => {
  expect(shellQuote(value)).toBe(quoted);
});
