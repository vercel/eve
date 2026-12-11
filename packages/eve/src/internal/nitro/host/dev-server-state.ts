import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { resolveDevelopmentStateDirectory } from "#internal/application/dev-environment.js";
import { parseHttpServerUrl } from "#shared/network-address.js";

const STATE_FILE_NAME = "dev-server-state.v1.json";

export interface DevelopmentServerRecord {
  url: string;
  pid: number;
  id: string;
}

function parseDevelopmentServerRecord(value: unknown): DevelopmentServerRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 3) {
    return undefined;
  }
  const { url, pid, id } = record;
  if (
    parseHttpServerUrl(url) === undefined ||
    typeof pid !== "number" ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    typeof id !== "string" ||
    id.length === 0
  ) {
    return undefined;
  }
  return { url: url as string, pid, id };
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
      return parseDevelopmentServerRecord(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }

  async write(record: DevelopmentServerRecord): Promise<void> {
    const state = parseDevelopmentServerRecord(record);
    if (state === undefined) {
      throw new Error("Invalid development server state record.");
    }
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
