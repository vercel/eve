import { defineExtension } from "eve/extension";
import { z } from "zod";
import type { GoalsHost } from "./lib/host.ts";

/** Autonomous outcome goals extension for eve agents. */
export default defineExtension({
  config: z.object({
    host: z
      .custom<GoalsHost>(
        (value) => typeof value === "object" && value !== null,
        "Pass a GoalsHost adapter as `host`.",
      )
      .optional(),
    dir: z.string().min(1).optional(),
  }),
});
