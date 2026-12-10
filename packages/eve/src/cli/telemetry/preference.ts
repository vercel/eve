import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";

import {
  createEveTelemetryIdentity,
  type EveCliTelemetryIdentity,
} from "#cli/telemetry/identity.js";
import { dirname, isAbsolute, join } from "node:path";

const EVE_TELEMETRY_NOTICE_VERSION = 1;

type EveTelemetryPreference = {
  readonly enabled: boolean;
  readonly notified: boolean;
};

function configuredDirectory(value: string | undefined, fallback: string): string {
  return value && isAbsolute(value) ? value : fallback;
}

function eveConfigPath(): string {
  const home = homedir();
  if (process.platform === "win32") {
    return join(
      configuredDirectory(process.env.APPDATA, join(home, "AppData", "Roaming")),
      "eve",
      "config.json",
    );
  }
  if (process.platform === "darwin") {
    return join(home, "Library", "Preferences", "eve", "config.json");
  }
  return join(
    configuredDirectory(process.env.XDG_CONFIG_HOME, join(home, ".config")),
    "eve",
    "config.json",
  );
}

type ParsedTelemetryConfig = {
  readonly enabled: boolean;
  readonly installationId?: string;
  readonly noticeVersion?: number;
  readonly notifiedAt?: string;
  readonly projectSalt?: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTelemetrySection(value: unknown): ParsedTelemetryConfig | undefined {
  if (!isPlainObject(value) || !isPlainObject(value.telemetry)) return undefined;
  const raw = value.telemetry;
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") return undefined;
  if (raw.installationId !== undefined && typeof raw.installationId !== "string") return undefined;
  if (
    raw.noticeVersion !== undefined &&
    (typeof raw.noticeVersion !== "number" ||
      !Number.isInteger(raw.noticeVersion) ||
      raw.noticeVersion <= 0)
  ) {
    return undefined;
  }
  if (raw.notifiedAt !== undefined && typeof raw.notifiedAt !== "string") return undefined;
  if (raw.projectSalt !== undefined && typeof raw.projectSalt !== "string") return undefined;
  return {
    enabled: raw.enabled ?? true,
    installationId: raw.installationId,
    noticeVersion: raw.noticeVersion,
    notifiedAt: raw.notifiedAt,
    projectSalt: raw.projectSalt,
  };
}

function parsePreference(value: unknown): EveTelemetryPreference {
  const telemetry = parseTelemetrySection(value);
  return {
    enabled: telemetry?.enabled ?? true,
    notified: telemetry?.noticeVersion === EVE_TELEMETRY_NOTICE_VERSION,
  };
}

export async function readEveTelemetryPreference(): Promise<EveTelemetryPreference> {
  try {
    return parsePreference(JSON.parse(await readFile(eveConfigPath(), "utf8")) as unknown);
  } catch {
    return { enabled: true, notified: false };
  }
}

export async function readOrCreateEveTelemetryIdentity(): Promise<EveCliTelemetryIdentity> {
  let telemetry: ParsedTelemetryConfig | undefined;
  try {
    telemetry = parseTelemetrySection(
      JSON.parse(await readFile(eveConfigPath(), "utf8")) as unknown,
    );
  } catch {}

  const identity =
    telemetry?.installationId && telemetry.projectSalt
      ? { installationId: telemetry.installationId, projectSalt: telemetry.projectSalt }
      : createEveTelemetryIdentity();
  if (
    telemetry?.installationId !== identity.installationId ||
    telemetry?.projectSalt !== identity.projectSalt
  ) {
    await updateEveTelemetryPreference(identity);
  }
  return identity;
}

async function updateEveTelemetryPreference(
  update: Record<string, boolean | number | string>,
): Promise<void> {
  const path = eveConfigPath();
  let existing: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (typeof parsed === "object" && parsed !== null) existing = parsed as Record<string, unknown>;
  } catch {}

  const telemetry =
    typeof existing.telemetry === "object" && existing.telemetry !== null ? existing.telemetry : {};
  const next = { ...existing, telemetry: { ...telemetry, ...update } };
  const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporaryPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    await rename(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

export async function setEveTelemetryEnabled(enabled: boolean): Promise<void> {
  await updateEveTelemetryPreference({ enabled });
}

export async function markEveTelemetryNotified(): Promise<void> {
  await updateEveTelemetryPreference({
    noticeVersion: EVE_TELEMETRY_NOTICE_VERSION,
    notifiedAt: new Date().toISOString(),
  });
}
