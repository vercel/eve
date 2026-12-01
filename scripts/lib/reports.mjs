import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { readJsonSync, writeJsonSync } from "./files.mjs";
import { prettyJson } from "./format.mjs";

export { prettyJson, readJsonSync, writeJsonSync };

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
