import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "#compiled/zod/index.js";
import { resolveDevelopmentStateDirectory } from "#internal/application/dev-environment.js";
import { httpServerUrlSchema } from "#shared/network-address.js";

const STATE_FILE_NAME = "dev-server-state.v1.json";

const developmentServerStateSchema = z
  .object({
    url: httpServerUrlSchema,
    pid: z.number().int().positive(),
    id: z.string().min(1),
  })
  .strict();

export type DevelopmentServerRecord = z.infer<typeof developmentServerStateSchema>;

const IPV6_LOOPBACK_HOSTNAME = "[::1]";
const IPV6_WILDCARD_LISTEN_HOSTNAMES: ReadonlySet<string> = new Set(["[::]", "::"]);

export const DEFAULT_DEVELOPMENT_SERVER_HOST = "127.0.0.1";

export function normalizeDevelopmentServerClientUrl(serverUrl: string): string {
  const url = new URL(serverUrl);

  if (IPV6_WILDCARD_LISTEN_HOSTNAMES.has(url.hostname)) {
    url.hostname = IPV6_LOOPBACK_HOSTNAME;
    return url.toString();
  }

  if (url.hostname === "0.0.0.0") {
    url.hostname = DEFAULT_DEVELOPMENT_SERVER_HOST;
    return url.toString();
  }

  return serverUrl;
}

export class DevelopmentServerState {
  readonly appRoot: string;
  readonly #stateDir: string;
  readonly #statePath: string;

  constructor(project: { readonly appRoot: string }) {
    this.appRoot = project.appRoot;
    this.#stateDir = resolveDevelopmentStateDirectory(this.appRoot);
    this.#statePath = join(this.#stateDir, STATE_FILE_NAME);
  }

  async read(): Promise<DevelopmentServerRecord | undefined> {
    let raw: string;

    try {
      raw = await readFile(this.#statePath, "utf8");
    } catch (error) {
      if (isErrnoException(error, "ENOENT")) {
        return undefined;
      }
      throw error;
    }

    try {
      const parsed = developmentServerStateSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  async write(record: DevelopmentServerRecord): Promise<void> {
    const state = developmentServerStateSchema.parse(record);
    await mkdir(this.#stateDir, { recursive: true });
    await writeFile(this.#statePath, `${JSON.stringify(state)}\n`, "utf8");
  }

  async remove(): Promise<void> {
    await rm(this.#statePath, { force: true });
  }
}

function isErrnoException(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}
