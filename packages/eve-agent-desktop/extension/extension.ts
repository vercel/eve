import { defineExtension } from "eve/extension";
import { z } from "zod";

import { CALL_DEADLINE_MS } from "./lib/process";

/** Adds desktop app control to an agent through the agent-desktop CLI, reading accessibility trees and acting on elements inside the agent's sandbox. */
export default defineExtension({
  config: z
    .object({
      /** Binary name or path inside the sandbox. Install it in the sandbox environment's `prepare` with `installAgentDesktop`. */
      binary: z.string().default("agent-desktop"),
      /**
       * Start the managed Xvfb display, session bus and window manager before a command when they are not running.
       * Turn off when the sandbox image already runs its own desktop session; set `display` to match it.
       */
      manageDesktop: z.boolean().default(true),
      /**
       * X display agent-desktop and launched apps use. Not `:99`, which `eve/extensions/computer-use` uses.
       * `null` targets a host or non-X11 desktop (macOS, Windows, or an inherited environment): no Linux `DISPLAY`
       * or accessibility environment is set, and `manageDesktop` must be off.
       */
      display: z.string().min(1).nullable().default(":100"),
      /**
       * Pass agent-desktop's global `--headed` flag, which allows physical pointer and keyboard input and focus changes.
       * Off by default: ref actions then use semantic accessibility calls only, and the pointer tools refuse.
       */
      headed: z.boolean().default(false),
      /**
       * Embed captured screenshots in the tool output as data URLs, so channels/UIs can render them inline and the
       * model sees the pixels. When off, the output carries only the sandbox path.
       */
      inlineScreenshots: z.boolean().default(true),
      /** Time budget in milliseconds for one tool call, including the install check and desktop start. A call that runs past it is killed. */
      callTimeoutMs: z.number().int().positive().max(2_147_483_647).default(CALL_DEADLINE_MS),
    })
    .superRefine((config, ctx) => {
      if (config.manageDesktop && config.display === null) {
        ctx.addIssue({
          code: "custom",
          path: ["display"],
          message:
            "display must be set when manageDesktop is true. Set manageDesktop: false to use a host desktop with display: null.",
        });
      }
    }),
});
