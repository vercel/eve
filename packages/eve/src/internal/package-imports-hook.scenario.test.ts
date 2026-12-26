import { execFile } from "node:child_process";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const runFile = promisify(execFile);
const createDirectory = useTemporaryDirectories();

const ENTRY = `
const results = {};
for (const [name, specifier] of [
  ["mapped", "#internal/module.js"],
  ["relative", "./internal/module.js"],
  ["missing", "#internal/missing.js"],
  ["directory", "#internal/folder.js"],
]) {
  try {
    const module = await import(specifier);
    results[name] = { format: module.format };
  } catch (error) {
    results[name] = { code: error.code };
  }
}
console.log(JSON.stringify(results));
`;

async function packageWithHook(): Promise<string> {
  const root = await createDirectory("eve-package-imports-hook-");
  const internal = join(root, "dist", "src", "internal");
  await mkdir(join(internal, "folder.js"), { recursive: true });
  for (const name of ["package-imports", "package-imports-hook"]) {
    const source = await readFile(new URL(`./${name}.ts`, import.meta.url), "utf8");
    await writeFile(join(internal, `${name}.js`), stripTypeScriptTypes(source));
  }
  await writeFile(
    join(internal, "module.js"),
    'export const format = typeof require === "undefined" ? "module" : "commonjs";\n',
  );
  await writeFile(join(root, "dist", "src", "entry.js"), ENTRY);
  const manifest = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  ) as { readonly imports: unknown };
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "eve", type: "module", imports: manifest.imports }),
  );
  return root;
}

async function importResults(root: string, hook: boolean): Promise<unknown> {
  const { stdout } = await runFile(
    process.execPath,
    [
      ...(hook
        ? ["--import", join(root, "dist", "src", "internal", "package-imports-hook.js")]
        : []),
      join(root, "dist", "src", "entry.js"),
    ],
    { cwd: root },
  );
  return JSON.parse(stdout);
}

describe("package imports hook", () => {
  it("resolves eve's imports as Node does, including its errors", async () => {
    const root = await packageWithHook();

    const withHook = await importResults(root, true);

    expect(withHook).toEqual({
      directory: { code: "ERR_UNSUPPORTED_DIR_IMPORT" },
      mapped: { format: "module" },
      missing: { code: "ERR_MODULE_NOT_FOUND" },
      relative: { format: "module" },
    });
    expect(withHook).toEqual(await importResults(root, false));
  });

  it("loads a symlinked @opentelemetry/api once, from its real path", async () => {
    const root = await packageWithHook();
    const store = join(root, "store", "@opentelemetry+api@1.9.0", "api");
    await mkdir(join(store, "build", "src"), { recursive: true });
    await writeFile(
      join(store, "package.json"),
      JSON.stringify({ name: "@opentelemetry/api", version: "1.9.0", main: "build/src/index.js" }),
    );
    await writeFile(
      join(store, "build", "src", "index.js"),
      "globalThis.otelLoads = (globalThis.otelLoads ?? 0) + 1;\nexports.marker = {};\n",
    );
    const appRoot = join(root, "app");
    await mkdir(join(appRoot, "node_modules", "@opentelemetry"), { recursive: true });
    await writeFile(join(appRoot, "package.json"), JSON.stringify({ name: "app" }));
    await symlink(store, join(appRoot, "node_modules", "@opentelemetry", "api"), "junction");
    await writeFile(
      join(root, "dist", "src", "otel-entry.js"),
      [
        'import { createRequire } from "node:module";',
        'import * as viaEve from "@opentelemetry/api";',
        'const viaApp = createRequire(process.env.APP_MANIFEST)("@opentelemetry/api");',
        "console.log(JSON.stringify({ loads: globalThis.otelLoads, same: viaEve.marker === viaApp.marker }));",
      ].join("\n"),
    );

    const { stdout } = await runFile(
      process.execPath,
      [
        "--import",
        join(root, "dist", "src", "internal", "package-imports-hook.js"),
        join(root, "dist", "src", "otel-entry.js"),
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          APP_MANIFEST: join(appRoot, "package.json"),
          EVE_DEV_WORKER_APP_ROOT: appRoot,
        },
      },
    );

    expect(JSON.parse(stdout)).toEqual({ loads: 1, same: true });
  });
});
