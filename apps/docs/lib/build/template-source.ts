import { readFile } from "node:fs/promises";
import path from "node:path";
import { type BuildHighlight, extractExcerpt } from "./data";

const repositoryRoot = () => path.join(process.cwd(), "../..");

const readTemplateFile = async (templatePath: string, file: string): Promise<string> => {
  "use cache";

  return readFile(path.join(repositoryRoot(), templatePath, file), "utf8");
};

/** Reads each highlight's excerpt from the template source. */
export const loadHighlightExcerpts = (
  templatePath: string,
  highlights: BuildHighlight[],
): Promise<string[]> =>
  Promise.all(
    highlights.map(async ({ file, start, end }) =>
      extractExcerpt(await readTemplateFile(templatePath, file), start, end),
    ),
  );
