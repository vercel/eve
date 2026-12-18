import { defineTool } from "eve/tools";
import { z } from "zod";

import { LATENCY_MS, sleep } from "../lib/fixture";

export default defineTool({
  description: "Search the product docs and return the best-matching passages.",
  inputSchema: z.object({ query: z.string() }),
  async execute({ query }) {
    await sleep(LATENCY_MS.searchDocs);
    return { query, results: [{ excerpt: `How to resolve: ${query}`, title: "Troubleshooting" }] };
  },
});
