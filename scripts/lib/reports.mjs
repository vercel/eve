import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export function readJsonSync(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function writeJsonSync(path, value) {
  writeFileSync(path, prettyJson(value));
}

export function prettyJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function writeReportFile(path, text) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

export async function emitReport(
  report,
  text,
  { outputJson, outputMarkdown },
  { stdout = outputMarkdown == null, write = writeReportFile } = {},
) {
  if (outputJson != null) await write(outputJson, prettyJson(report));
  if (outputMarkdown != null) await write(outputMarkdown, text);
  if (stdout) process.stdout.write(text);
}

export function markdownTable(headers, rows, numericColumnsFrom = headers.length) {
  const row = (cells) => `| ${cells.join(" | ")} |`;
  return [
    row(headers),
    row(headers.map((_, i) => (i >= numericColumnsFrom ? "---:" : "---"))),
    ...rows.map(row),
  ];
}

export function enumValue(...choices) {
  return (value, flag) => {
    if (!choices.includes(value)) {
      throw new Error(
        `The "${flag}" value must be ${choices.map((choice) => `"${choice}"`).join(" or ")}.`,
      );
    }
    return value;
  };
}

export function parseReportArgs(usage, options, required, argv = process.argv.slice(2)) {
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
