import { authenticateOidc, type VerifyOidcConfig } from "#channel/auth/definitions.js";
import type { CurrentVercelProject } from "#channel/auth/vercel-oidc-project.js";

export async function authenticateOidcStrategy(input: {
  readonly token: string;
  readonly strategy: VerifyOidcConfig & {
    readonly kind: "oidc";
    readonly acceptCurrentVercelProject: boolean;
    readonly currentVercelProject?: CurrentVercelProject;
    readonly discoveryUrl: string;
  };
}) {
  const r = await authenticateOidc(input.token, input.strategy);
  return r.kind === "authenticated"
    ? { kind: "authenticated" as const, principal: r.sessionAuth }
    : r;
}
