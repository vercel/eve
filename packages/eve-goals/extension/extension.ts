import { defineExtension } from "eve/extension";
import { z } from "zod";
import type { GoalsHost, GoalStore } from "./lib/host.ts";
import type { GoalBoardClient } from "./lib/stores/board.ts";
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
      .custom<GoalBoardClient>(
        (value) => typeof value === "object" && value !== null,
        "Pass a GoalBoardClient as `board`.",
      )
      .optional(),
    boardChannel: z.string().min(1).optional(),
    libsql: z
      .custom<LibsqlClient>(
        (value) => typeof value === "object" && value !== null,
        "Pass a LibsqlClient as `libsql`.",
      )
      .optional(),
    dir: z.string().min(1).optional(),
  }),
});
