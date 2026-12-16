import { setTimeout as sleep } from "node:timers/promises";

import { z } from "#compiled/zod/index.js";

const PHOTON_DASHBOARD_HOST = "https://app.photon.codes";
const PHOTON_SPECTRUM_HOST = "https://spectrum.photon.codes";
const PHOTON_DEVICE_CLIENT_ID = "photon-cli";
const PHOTON_HTTP_TIMEOUT_MS = 15_000;
const E164 = /^\+[1-9]\d{6,14}$/;

function withRequestTimeout(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(PHOTON_HTTP_TIMEOUT_MS);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

export function validatePhotonPhoneNumber(value: string): string | null {
  const phoneNumber = value.trim();
  if (!E164.test(phoneNumber)) {
    return "Use E.164 format: + followed by 7–15 digits, for example +15551234567";
  }
  if (phoneNumber.startsWith("+1") && phoneNumber.length !== 12) {
    return "US and Canadian numbers must be +1 followed by exactly 10 digits";
  }
  return null;
}

const DeviceAuthorizationSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri_complete: z.string().url().optional(),
  verification_uri: z.string().url().optional(),
  expires_in: z.number().positive().optional(),
  interval: z.number().positive().optional(),
});

const DeviceTokenSchema = z.object({
  access_token: z.string().min(1).optional(),
  accessToken: z.string().min(1).optional(),
});

const ProjectSchema = z.object({ id: z.string().min(1) });
const ProjectSecretSchema = z.object({ projectSecret: z.string().min(1) });
const ErrorResponseSchema = z.object({
  error: z.unknown().optional(),
  message: z.unknown().optional(),
});
const PhoneRegistrationSchema = z.object({
  data: z.object({ assignedPhoneNumber: z.string().min(1) }),
});
const DedicatedLineSchema = z.object({
  data: z.object({ line: z.object({ phoneNumber: z.string().min(1) }) }),
});

interface DeviceCodeResponse {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
  interval: number;
}

export interface PhotonManagedProject {
  projectId: string;
  projectSecret: string;
  assignedPhoneNumber?: string;
  cleanup(): Promise<void>;
}

interface PhotonDeviceAuthorization {
  userCode: string;
  verificationUrl: string;
}

interface ProvisionPhotonProjectOptions {
  projectName: string;
  phoneNumber: string;
  onAuthorization(authorization: PhotonDeviceAuthorization): void;
  signal?: AbortSignal;
  deps?: PhotonManagementDeps;
}

interface UsePhotonProjectOptions {
  projectId: string;
  projectSecret: string;
  dedicatedLine?: string;
  phoneNumber?: string;
  deps?: PhotonManagementDeps;
}

interface PhotonManagementDeps {
  fetch: typeof fetch;
  delay(ms: number, signal?: AbortSignal): Promise<void>;
}

const defaultDeps: PhotonManagementDeps = {
  fetch,
  delay: (ms, signal) => sleep(ms, undefined, { signal }),
};

function errorDetail(body: unknown, fallback: string): string {
  const parsed = ErrorResponseSchema.safeParse(body);
  return String(parsed.success ? (parsed.data.error ?? parsed.data.message ?? fallback) : fallback);
}

function parsePhotonResponse<T>(schema: z.ZodType<T>, body: unknown, message: string): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new Error(message);
  return parsed.data;
}

async function json(response: Response, action: string): Promise<unknown> {
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    throw new Error(`Photon ${action} failed: ${errorDetail(body, response.statusText)}`);
  }
  return body;
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

function basic(projectId: string, projectSecret: string): Record<string, string> {
  return {
    authorization: `Basic ${Buffer.from(`${projectId}:${projectSecret}`).toString("base64")}`,
    "content-type": "application/json",
  };
}

async function requestDeviceCode(
  deps: PhotonManagementDeps,
  signal?: AbortSignal,
): Promise<DeviceCodeResponse> {
  const response = await deps.fetch(`${PHOTON_DASHBOARD_HOST}/api/auth/device/code`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: PHOTON_DEVICE_CLIENT_ID, scope: "openid profile email" }),
    signal: withRequestTimeout(signal),
  });
  const body = parsePhotonResponse(
    DeviceAuthorizationSchema,
    await json(response, "device login"),
    "Photon returned an invalid device authorization response.",
  );
  const verificationUrl = body.verification_uri_complete ?? body.verification_uri;
  if (verificationUrl === undefined) {
    throw new Error("Photon returned an invalid device authorization response.");
  }
  return {
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUrl,
    expiresIn: body.expires_in ?? 1800,
    interval: body.interval ?? 5,
  };
}

async function pollForToken(
  code: DeviceCodeResponse,
  deps: PhotonManagementDeps,
  signal?: AbortSignal,
): Promise<string> {
  const deadline = Date.now() + code.expiresIn * 1000;
  let intervalMs = code.interval * 1000;
  while (Date.now() < deadline) {
    await deps.delay(intervalMs, signal);
    const response = await deps.fetch(`${PHOTON_DASHBOARD_HOST}/api/auth/device/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: code.deviceCode,
        client_id: PHOTON_DEVICE_CLIENT_ID,
      }),
      signal: withRequestTimeout(signal),
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (response.ok) {
      const token = parsePhotonResponse(
        DeviceTokenSchema,
        body,
        "Photon approved device login without returning an access token.",
      );
      if (token.access_token !== undefined) return token.access_token;
      if (token.accessToken !== undefined) return token.accessToken;
      throw new Error("Photon approved device login without returning an access token.");
    }
    const error = ErrorResponseSchema.safeParse(body);
    const statusCode = error.success ? (error.data.error ?? error.data.message) : undefined;
    if (statusCode === "authorization_pending") continue;
    if (statusCode === "slow_down" || response.status === 429) {
      intervalMs += response.status === 429 ? 10_000 : 5_000;
      continue;
    }
    throw new Error(`Photon device login failed: ${String(statusCode ?? response.statusText)}`);
  }
  throw new Error("Photon device login timed out.");
}

async function createProject(
  token: string,
  name: string,
  deps: PhotonManagementDeps,
  signal?: AbortSignal,
): Promise<string> {
  const response = await deps.fetch(`${PHOTON_DASHBOARD_HOST}/api/projects`, {
    method: "POST",
    headers: bearer(token),
    body: JSON.stringify({
      name,
      location: "United States",
      platforms: ["imessage"],
      template: false,
      observability: false,
    }),
    signal: withRequestTimeout(signal),
  });
  return parsePhotonResponse(
    ProjectSchema,
    await json(response, "project creation"),
    "Photon did not return a project ID.",
  ).id;
}

async function regenerateSecret(
  token: string,
  projectId: string,
  deps: PhotonManagementDeps,
  signal?: AbortSignal,
): Promise<string> {
  const response = await deps.fetch(
    `${PHOTON_DASHBOARD_HOST}/api/projects/${encodeURIComponent(projectId)}/regenerate-secret`,
    { method: "POST", headers: bearer(token), body: "{}", signal: withRequestTimeout(signal) },
  );
  return parsePhotonResponse(
    ProjectSecretSchema,
    await json(response, "project credential provisioning"),
    "Photon did not return the new project secret.",
  ).projectSecret;
}

async function registerUser(
  projectId: string,
  projectSecret: string,
  phoneNumber: string,
  deps: PhotonManagementDeps,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const response = await deps.fetch(
    `${PHOTON_SPECTRUM_HOST}/projects/${encodeURIComponent(projectId)}/users/`,
    {
      method: "POST",
      headers: basic(projectId, projectSecret),
      body: JSON.stringify({ type: "shared", phoneNumber }),
      signal: withRequestTimeout(signal),
    },
  );
  const body = parsePhotonResponse(
    PhoneRegistrationSchema,
    await json(response, "phone registration"),
    "Photon returned an invalid phone registration response.",
  );
  return body.data.assignedPhoneNumber;
}

export async function findDedicatedPhotonLine(input: {
  projectId: string;
  projectSecret: string;
  signal?: AbortSignal;
  deps?: Pick<PhotonManagementDeps, "fetch">;
}): Promise<string | undefined> {
  const response = await (input.deps?.fetch ?? fetch)(
    `${PHOTON_SPECTRUM_HOST}/projects/${encodeURIComponent(input.projectId)}/lines/route`,
    {
      headers: basic(input.projectId, input.projectSecret),
      signal: withRequestTimeout(input.signal),
    },
  );
  if (response.status === 404) return undefined;
  return parsePhotonResponse(
    DedicatedLineSchema,
    await json(response, "dedicated line lookup"),
    "Photon returned an invalid dedicated line response.",
  ).data.line.phoneNumber;
}

async function deleteProject(
  token: string,
  projectId: string,
  deps: PhotonManagementDeps,
): Promise<void> {
  const response = await deps.fetch(
    `${PHOTON_DASHBOARD_HOST}/api/projects/${encodeURIComponent(projectId)}`,
    { method: "DELETE", headers: bearer(token), signal: withRequestTimeout() },
  );
  if (!response.ok && response.status !== 404) await json(response, "project cleanup");
}

export async function provisionPhotonProject(
  options: ProvisionPhotonProjectOptions,
): Promise<PhotonManagedProject> {
  const phoneNumber = options.phoneNumber.trim();
  const validationError = validatePhotonPhoneNumber(phoneNumber);
  if (validationError !== null)
    throw new Error(`Photon phone number is invalid. ${validationError}.`);
  const deps = options.deps ?? defaultDeps;
  const code = await requestDeviceCode(deps, options.signal);
  options.onAuthorization({ userCode: code.userCode, verificationUrl: code.verificationUrl });
  const token = await pollForToken(code, deps, options.signal);
  const projectId = await createProject(token, options.projectName, deps, options.signal);
  const cleanup = () => deleteProject(token, projectId, deps);
  try {
    const projectSecret = await regenerateSecret(token, projectId, deps, options.signal);
    const assignedPhoneNumber = await registerUser(
      projectId,
      projectSecret,
      phoneNumber,
      deps,
      options.signal,
    );
    return assignedPhoneNumber === undefined
      ? { projectId, projectSecret, cleanup }
      : { projectId, projectSecret, assignedPhoneNumber, cleanup };
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
}

export async function usePhotonProject(
  options: UsePhotonProjectOptions,
): Promise<PhotonManagedProject> {
  const projectId = options.projectId.trim();
  const projectSecret = options.projectSecret.trim();
  if (!projectId || !projectSecret) {
    throw new Error("Photon project ID and project secret are required.");
  }
  const dedicatedLine =
    options.dedicatedLine ??
    (await findDedicatedPhotonLine({
      projectId,
      projectSecret,
      deps: options.deps,
    }));
  if (dedicatedLine !== undefined) {
    return {
      projectId,
      projectSecret,
      assignedPhoneNumber: dedicatedLine,
      cleanup: async () => {},
    };
  }
  if (options.phoneNumber === undefined) {
    throw new Error("Photon phone number is required for projects without a dedicated line.");
  }
  const phoneNumber = options.phoneNumber.trim();
  const validationError = validatePhotonPhoneNumber(phoneNumber);
  if (validationError !== null)
    throw new Error(`Photon phone number is invalid. ${validationError}.`);
  const assignedPhoneNumber = await registerUser(
    projectId,
    projectSecret,
    phoneNumber,
    options.deps ?? defaultDeps,
  );
  return { projectId, projectSecret, assignedPhoneNumber, cleanup: async () => {} };
}
