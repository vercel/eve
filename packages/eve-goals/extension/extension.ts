import { defineExtension } from "eve/extension";
import { z } from "zod";
import type { GoalsHost, GoalStore, GoalTransport } from "./lib/host.ts";
import type { LibsqlClient } from "./lib/stores/libsql.ts";

/** Autonomous outcome goals extension for eve agents. */
export default defineExtension({
  config: z.object({
    host: z
      .custom<GoalsHost>(
        (value) => typeof value === "object" && value !== null,
        "Pass a GoalsHost adapter as `host`.",
      )
      .optional(),
    store: z
      .custom<GoalStore>(
        (value) => typeof value === "object" && value !== null,
        "Pass a GoalStore implementation as `store`.",
      )
      .optional(),
    board: z
      .custom<GoalTransport>(
        (value) => typeof value === "object" && value !== null,
        "Pass a Board GoalTransport as `board`.",
      )
      .optional(),
    libsql: z
      .custom<LibsqlClient>(
        (value) => typeof value === "object" && value !== null,
        "Pass a LibsqlClient as `libsql`.",
      )
      .optional(),
    dir: z.string().min(1).optional(),
    allowUnmeteredUsage: z.boolean().optional(),
  }),
});
