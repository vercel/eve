import { defineDynamic, defineInstructions } from "eve/instructions";

import {
  formatRepositoryGuidance,
  readClonedRepositories,
  readRepositoryGuidance,
} from "../lib/repository-guidance.ts";

export default defineDynamic(async (ctx) => {
  if (ctx.turn === null) return null;
  const roots = readClonedRepositories();
  if (roots.length === 0) return null;
  try {
    const files = await ctx.memo(["repository-guidance", ...roots], async () => {
      const sandbox = await ctx.getSandbox();
      const loaded = await Promise.all(roots.map((root) => readRepositoryGuidance(sandbox, root)));
      return loaded.flat();
    });
    return files.length === 0
      ? null
      : defineInstructions({ content: formatRepositoryGuidance(files), role: "user" });
  } catch {
    return null;
  }
});
