import { defineExtension } from "eve/extension";
import type { AuthFn, AuthResult } from "eve/channels/auth";
import { z } from "zod";

import { normalizeRoute } from "./lib/create.ts";
import type { AhpAllowedPrincipalsPolicy, AhpPrincipalProfile } from "./lib/multiplayer.ts";

const authFn = z.custom<AuthFn<Request> | readonly AuthFn<Request>[]>(
  (value) =>
    typeof value === "function" ||
    (Array.isArray(value) && value.every((entry) => typeof entry === "function")),
  "an eve route-auth policy such as none() or localDev()",
);

const onAuthenticate = z.custom<
  (input: { readonly resource: string; readonly token: string }) => void | Promise<void>
>((value) => typeof value === "function", "expected a function");

const sessionNamespace = z.custom<(auth: AuthResult) => string>(
  (value) => typeof value === "function",
  "expected a function from AuthResult to string",
);

const principalProfile = z.custom<(auth: AuthResult) => AhpPrincipalProfile>(
  (value) => typeof value === "function",
  "expected a function from AuthResult to principal fields",
);

const allowedPrincipals = z.custom<AhpAllowedPrincipalsPolicy>(
  (value) => typeof value === "function",
  "expected a function returning principal IDs",
);

/**
 * Mounts the Agent Host Protocol channel so AHP clients can list sessions, create chats, stream
 * turns, answer approvals, and reconnect to durable eve sessions.
 */
export default defineExtension({
  config: z.object({
    /** Who may open the AHP WebSocket. Use `none()` for explicit public access. */
    auth: authFn,
    /** Completes an AHP `authenticate` request for a resource that needs eve connector sign-in. */
    onAuthenticate: onAuthenticate.optional(),
    /** Shares sessions among every verified principal mapped to the same namespace. */
    sessionNamespace: sessionNamespace.optional(),
    /** Adds presentation fields to the server-derived principal identity. */
    principalProfile: principalProfile.optional(),
    /** Narrows which principals may answer a pending interaction. */
    allowedPrincipals: allowedPrincipals.optional(),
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
