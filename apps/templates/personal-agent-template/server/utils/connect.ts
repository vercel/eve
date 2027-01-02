import type { ConnectorDef, ConnectorStatus } from "#shared/types/connector";
import { CONNECT_USER_ISSUER } from "#shared/connect";
import type { ConnectTokenSubject } from "@vercel/connect";
import {
  ConnectError,
  ConnectorInstallationRequiredError,
  getTokenResponse,
  NoValidTokenError,
  revokeToken,
  startAuthorization,
  UserAuthorizationRequiredError,
} from "@vercel/connect";

/** Matches the issuer `appSession()` authenticates with in agent/channels/eve.ts. */
function userSubject(userId: string): ConnectTokenSubject {
  return { type: "user", id: userId, issuer: CONNECT_USER_ISSUER };
}

function tokenParams(def: ConnectorDef, subject: ConnectTokenSubject, installationId?: string) {
  const params: {
    subject: ConnectTokenSubject;
    scopes?: string[];
    installationId?: string;
  } = { subject };
  if (def.scopes.length) {
    params.scopes = def.scopes;
  }
  if (installationId) {
    params.installationId = installationId;
  }
  return params;
}

function isMissingGrantError(error: unknown) {
  return error instanceof UserAuthorizationRequiredError || error instanceof NoValidTokenError;
}

function connectCreateCommand(def: ConnectorDef) {
  if (def.id === "github") {
    return "vercel connect create github --name personal-agent";
  }

  return "vercel connect create mcp.linear.app --name linear";
}

function formatSetupHint(def: ConnectorDef, reason: "missing" | "not_linked") {
  if (reason === "missing") {
    return [
      "Create the connector, then attach it to this project:",
      connectCreateCommand(def),
      `vercel connect attach ${def.connector}`,
      "Update the connector UID in server/connectors.ts if it differs from `vercel connect list`.",
    ].join("\n");
  }

  return `Run: vercel connect attach ${def.connector}`;
}

function mapConnectError(error: unknown, def: ConnectorDef): ConnectorStatus {
  if (isMissingGrantError(error)) {
    return { state: "not_connected" };
  }

  if (error instanceof ConnectorInstallationRequiredError) {
    return { state: "installation_required" };
  }

  if (error instanceof ConnectError) {
    const code = error.code?.toLowerCase();
    const message = error.message.toLowerCase();

    if (
      code === "connector_not_found" ||
      code === "client_not_found" ||
      message.includes("connector not found") ||
      message.includes("no connector found")
    ) {
      return {
        state: "setup_required",
        message: `Connector "${def.connector}" is not registered on your Vercel team.`,
        hint: formatSetupHint(def, "missing"),
      };
    }

    if (
      code === "client_not_linked_to_project" ||
      code === "client_not_enabled_for_environment" ||
      message.includes("not linked") ||
      message.includes("not enabled for environment")
    ) {
      return {
        state: "setup_required",
        message: `Connector "${def.connector}" is not attached to this project.`,
        hint: formatSetupHint(def, "not_linked"),
      };
    }

    return { state: "error", message: error.message };
  }

  if (error instanceof Error) {
    return { state: "error", message: error.message };
  }

  return { state: "error", message: "Unknown Connect error" };
}

function userTokenResponse(def: ConnectorDef, userId: string, installationId?: string) {
  return getTokenResponse(def.connector, tokenParams(def, userSubject(userId), installationId));
}

export async function probeStatus(def: ConnectorDef, userId: string): Promise<ConnectorStatus> {
  try {
    const response = await userTokenResponse(def, userId);

    return {
      state: "connected",
      installationId: response.installationId,
      label: response.name,
    };
  } catch (error) {
    return mapConnectError(error, def);
  }
}

export async function mintUserToken(
  def: ConnectorDef,
  userId: string,
  installationId?: string,
): Promise<string> {
  const response = await userTokenResponse(def, userId, installationId);
  return response.token;
}

export async function startConnectFlow(def: ConnectorDef, userId: string, callbackUrl: string) {
  return startAuthorization(def.connector, tokenParams(def, userSubject(userId), undefined), {
    callbackUrl,
  });
}

export function isValidEveResumeUrl(url: string, origin: string) {
  try {
    const parsed = new URL(url);
    const expected = new URL(origin);

    if (parsed.origin !== expected.origin) {
      return false;
    }

    // The caller forwards the string it was given, so accept only the exact
    // form eve mints: no userinfo, query or fragment, nothing the URL parser
    // had to normalize (`..`, backslashes). eve builds it with `URL#toString`.
    if (url !== `${parsed.origin}${parsed.pathname}`) {
      return false;
    }

    // eve's `/eve/v1/connections/:name/callback/:attemptId/:token`.
    return /^\/eve\/v1\/connections\/[^/]+\/callback\/[^/]+\/[^/]+$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

export async function revokeConnection(
  def: ConnectorDef,
  userId: string,
  installationId?: string,
): Promise<void> {
  try {
    const revokeParams: { subject: ConnectTokenSubject; installationId?: string } = {
      subject: userSubject(userId),
    };
    if (installationId) {
      revokeParams.installationId = installationId;
    }
    await revokeToken(def.connector, revokeParams);
  } catch (error) {
    if (!isMissingGrantError(error)) {
      throw error;
    }
  }
}
