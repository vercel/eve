import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const [answerPath, expectedPath] = process.argv.slice(2);
const expected = JSON.parse(readFileSync(expectedPath, "utf8"));

function fail(reason) {
  console.error(`FAIL: ${reason}`);
  process.exit(1);
}

const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/u;
let answer;
try {
  const text = readFileSync(answerPath, "utf8").trim();
  answer = JSON.parse(fenced.exec(text)?.[1] ?? text);
} catch (error) {
  fail(`answer is missing or not valid JSON (${error.message})`);
}
if (answer === null || typeof answer !== "object" || Array.isArray(answer)) {
  fail("answer must be a JSON object");
}
if (answer.tool !== expected.tool) fail(`tool ${JSON.stringify(answer.tool)} != ${expected.tool}`);
const args = answer.arguments;
if (args === null || typeof args !== "object" || Array.isArray(args)) {
  fail("arguments must be a JSON object");
}

const caseInsensitive = new Set(expected.caseInsensitive);
function normalize(key, value) {
  const scalar = typeof value === "number" ? String(value) : value;
  if (typeof scalar !== "string") return scalar;
  const trimmed = scalar.trim();
  return caseInsensitive.has(key) ? trimmed.toLowerCase() : trimmed;
}

function matches(key, got, want) {
  return [want, ...(expected.acceptedValues[key] ?? [])].some((candidate) =>
    isDeepStrictEqual(normalize(key, got), normalize(key, candidate)),
  );
}

const optional = new Set(Object.keys(expected.optionalArguments));
for (const key of Object.keys(args)) {
  if (!expected.schemaParameters.includes(key)) fail(`argument ${key} is not in the tool schema`);
  if (!(key in expected.arguments) && !optional.has(key)) fail(`unexpected argument ${key}`);
}
for (const [key, want] of Object.entries(expected.arguments)) {
  if (!(key in args)) fail(`missing argument ${key}`);
  if (!matches(key, args[key], want)) {
    fail(`argument ${key}: ${JSON.stringify(args[key])} != ${JSON.stringify(want)}`);
  }
}
for (const [key, want] of Object.entries(expected.optionalArguments)) {
  if (key in args && !matches(key, args[key], want)) {
    fail(`argument ${key}: ${JSON.stringify(args[key])} != default ${JSON.stringify(want)}`);
  }
}
console.log("PASS");
