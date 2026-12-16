import { defineExtension } from "eve/extension";
import { z } from "zod";

export default defineExtension({
  config: z.object({
    token: z.string(),
    queue: z.string(),
    baseUrl: z.string().url().default("https://helpdesk.northwind.dev"),
  }),
});
