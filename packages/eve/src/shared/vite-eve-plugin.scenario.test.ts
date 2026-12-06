import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createServer, resolveConfig } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createEveVitePlugin } from "./vite-eve-plugin.js";

const state = {
  deny: [] as string[],
  origin: "",
  previousHome: new Map<string, string | undefined>(),
  root: "",
};
const close: (() => Promise<void>)[] = [];

beforeAll(async () => {
  state.root = await realpath(await mkdtemp(join(tmpdir(), "eve-vite-fs-")));
  for (const name of ["HOME", "USERPROFILE"]) {
    state.previousHome.set(name, process.env[name]);
    process.env[name] = join(state.root, "home");
  }
  const appRoot = join(state.root, "app");
  await mkdir(join(appRoot, ".eve", "logs"), { recursive: true });
  await writeFile(join(appRoot, ".eve", "logs", "dev.log"), "private log");
  await writeFile(join(appRoot, ".env"), "SECRET=1");
  await writeFile(join(appRoot, "hello.txt"), "hello");
  vi.stubEnv("EVE_BASE_URL", "http://127.0.0.1:1");
  const vite = await createServer({
    configFile: false,
    logLevel: "silent",
    plugins: [createEveVitePlugin({ host: { label: "Test", slug: "test" }, options: {} })],
    root: appRoot,
    server: { host: "127.0.0.1", port: 0 },
  });
  close.push(async () => await vite.close());
  state.deny = vite.config.server.fs.deny;
  await vite.listen();
  state.origin = `http://127.0.0.1:${String((vite.httpServer!.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  for (const callback of close) await callback();
  vi.unstubAllEnvs();
  for (const [name, value] of state.previousHome) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(state.root, { force: true, recursive: true });
});

async function status(path: string): Promise<number> {
  const response = await fetch(`${state.origin}${path}`);
  await response.body?.cancel();
  return response.status;
}

describe("eve Vite plugin dev server", () => {
  it("adds the eve state directory to Vite's default denied files", async () => {
    const defaults = await resolveConfig({ configFile: false, root: state.root }, "serve");
    expect(state.deny).toEqual([...defaults.server.fs.deny, "**/.eve/**"]);
  });

  it("serves ordinary project files", async () => {
    expect(await status("/hello.txt")).toBe(200);
  });

  it.each([
    "/.eve/logs/dev.log",
    "/.eve/logs/dev.log?raw",
    "/.eve/logs/dev.log?import&raw",
    "/.env",
  ])("refuses %s", async (path) => {
    expect([403, 404]).toContain(await status(path));
  });

  it("refuses the eve state directory through /@fs", async () => {
    const file = join(state.root, "app", ".eve", "logs", "dev.log").replaceAll("\\", "/");
    expect([403, 404]).toContain(await status(`/@fs${file.startsWith("/") ? "" : "/"}${file}`));
  });
});
