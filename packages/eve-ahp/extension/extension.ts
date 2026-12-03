import { defineExtension } from "eve/extension";
import { z } from "zod";

import { normalizeRoute } from "./lib/create.ts";

/**
 * Mounts the Agent Host Protocol channel so AHP clients can list sessions, create chats, stream
 * turns, answer approvals, and reconnect to durable eve sessions.
 */
export default defineExtension({
  config: z.object({
    /** Agent provider ID advertised to AHP clients. Defaults to `"eve"`. */
    provider: z.string().min(1).optional(),
    /** Human-readable agent name advertised on `ahp-root://`. */
    name: z.string().min(1).optional(),
    /** Description advertised on `ahp-root://`. */
    description: z.string().min(1).optional(),
    /** Model identifiers advertised for the agent. */
    models: z.array(z.string().min(1)).optional(),
    /** WebSocket route serving AHP. Defaults to `"/eve/v1/ahp"`. */
    route: z
      .string()
      .min(1)
      .refine((value) => {
        try {
          normalizeRoute(value);
          return true;
        } catch {
          return false;
        }
      }, 'an absolute path without a trailing slash or query string, such as "/eve/v1/ahp"')
      .optional(),
  }),
});
