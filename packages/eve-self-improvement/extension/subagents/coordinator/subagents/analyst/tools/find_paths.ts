import { defineTool } from "eve/tools";
import { z } from "zod";
import extension from "../../../../../extension.js";
import { isCandidatePath, safePath } from "../../../../../lib/config.js";
import { authorizeAnalyst } from "../../../../../lib/delegation.js";
import { GitHub } from "../../../../../lib/providers.js";

const limit = 30;

export default defineTool({
  description:
    "Find application file paths containing a literal fragment at the experiment's base. Returns names and path eligibility only, not contents. Narrow the fragment if truncated.",
  inputSchema: z.object({ query: z.string().trim().min(2).max(120) }),
  outputSchema: z.object({
    matches: z.array(z.object({ path: z.string(), allowed: z.boolean() })).max(limit),
    truncated: z.boolean(),
  }),
  async execute({ query }, ctx) {
    const c = extension.config;
    const { base, status } = await authorizeAnalyst(c, ctx);
    if (status !== "analyzing") throw new Error("Path lookup requires an active analysis");
    const git = new GitHub(c);
    const { directory } = c.repository;
    let root = base;
    if (directory !== ".") {
      const entry = (await git.tree(base, [directory])).get(directory);
      if (entry?.type !== "tree") throw new Error("Application directory unavailable");
      root = entry.sha;
    }
    const matches: { path: string; allowed: boolean }[] = [];
    const fragment = query.toLowerCase();
    for (const [name, file] of await git.tree(root)) {
      if (file.type !== "blob" || file.mode !== "100644" || !safePath(name)) continue;
      const path = directory === "." ? name : `${directory}/${name}`;
      if (!path.toLowerCase().includes(fragment)) continue;
      if (matches.length === limit) return { matches, truncated: true };
      matches.push({ path, allowed: isCandidatePath(c, path) });
    }
    return { matches, truncated: false };
  },
});
