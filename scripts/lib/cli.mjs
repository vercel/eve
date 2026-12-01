import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function isMainModule(importMetaUrl) {
  return process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(importMetaUrl);
}

/**
 * @param {string[]} argv
 * @param {{ usage: string[]; flags?: Record<string, string>; options: Record<string, string>; required: string[] }} spec
 */
export function parseArguments(argv, spec) {
  const flags = spec.flags ?? {};
  /** @type {Record<string, string | boolean>} */
  const parsed = Object.fromEntries(Object.values(flags).map((key) => [key, false]));

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];

    if (argument === "--help") {
      process.stdout.write(`${spec.usage.join("\n")}\n`);
      process.exit(0);
    }

    if (Object.hasOwn(flags, argument)) {
      parsed[flags[argument]] = true;
      continue;
    }

    const value = argv[index + 1];

    if (value === undefined) {
      throw new Error(`Missing value for "${argument}".`);
    }

    if (!Object.hasOwn(spec.options, argument)) {
      throw new Error(`Unknown argument "${argument}".`);
    }

    parsed[spec.options[argument]] = value;
    index += 1;
  }

  for (const argument of spec.required) {
    if (!parsed[spec.options[argument]]) {
      throw new Error(`The "${argument}" option is required.`);
    }
  }

  return parsed;
}

export function parseFlags(usage, options, required, argv = process.argv.slice(2)) {
  const keyOf = (flag) => flag.slice(2).replace(/-(\w)/g, (_, letter) => letter.toUpperCase());
  const definitions = new Map(options.map(([syntax, , parse]) => [syntax.split(" ")[0], parse]));
  const parsed = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    if (flag === "--help") {
      const rows = [...options, ["--help", "Show this help text"]];
      const width = Math.max(...rows.map(([syntax]) => syntax.length)) + 2;
      const lines = rows.map(([syntax, help]) => `  ${syntax.padEnd(width)}${help}`);
      process.stdout.write(`Usage: node ./scripts/${usage}\n\nOptions:\n${lines.join("\n")}\n`);
      process.exit(0);
    }
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`Missing value for "${flag}".`);
    if (!definitions.has(flag)) throw new Error(`Unknown argument "${flag}".`);
    const key = keyOf(flag);
    const parse = definitions.get(flag);
    parsed[key] = parse ? parse(value, flag, parsed[key]) : value;
  }
  for (const flag of required) {
    const key = keyOf(flag);
    if (parsed[key] === undefined) throw new Error(`The "${flag}" option is required.`);
  }
  return parsed;
}
