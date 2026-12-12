import { zodSchema } from "ai";
import { z } from "#compiled/zod/index.js";

const emptyInput = zodSchema(z.object({}));

export const builtinProviderTools = {
  anthropic: {
    id: "anthropic.web_search_20250305",
    inputSchema: zodSchema(z.object({ query: z.string() })),
    supportsDeferredResults: true,
  },
  google: { id: "google.google_search", inputSchema: emptyInput },
  openai: { id: "openai.web_search", inputSchema: emptyInput },
} as const;
