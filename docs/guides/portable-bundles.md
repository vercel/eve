---
title: "Portable bundles"
description: "Compile an agent once with eve/bundle and run the result from any directory."
related:
  - /docs/guides/deployment
  - /docs/reference/typescript-api
  - /docs/reference/cli
---

A portable bundle is an agent compiled into one directory that contains no path from the machine that built it. Use one when the build and the run happen in different places: you compile once, store the result, and a runner loads it later under a different directory, on a different machine, or after the source is deleted.

`eve build` and `eve info` write `.eve/compile/` with paths into the app and into `node_modules`, so that output only works where it was built (`eve dev` compiles in memory). `compilePortableBundle` from `eve/bundle` writes the same directory without them.

## Compile a bundle

```ts
import { compilePortableBundle } from "eve/bundle";

const bundle = await compilePortableBundle({
  startPath: "./my-agent",
  outDir: "./bundles/my-agent",
});

console.log(bundle.agentName, bundle.bundleFormatVersion);
console.log(bundle.compileDirectoryPath);
```

| Option             | Description                                                                                                                               |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `startPath`        | The app root, or any directory below it. eve finds the root from there.                                                                   |
| `outDir`           | The directory that receives `.eve/compile/`. It must not resolve to the app's own `.eve/compile`, including through a symlink.            |
| `prewarmSandboxes` | Prepare the sandbox templates and write `sandbox-prepared-artifacts.json`. Defaults to `true`. Set `false` when no provider is available. |
| `log`              | Receives progress messages from the compile.                                                                                              |

The call returns the bundle's `agentName`, its `bundleFormatVersion`, and `compileDirectoryPath`, the `<outDir>/.eve/compile` directory.

## Run it somewhere else

Copy `<outDir>/.eve` next to a `package.json` and a `node_modules` that has `eve` installed. The bundle imports only bare package names, so it resolves them from wherever it sits.

```ts
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function placeBundle(outDir: string, runRoot: string): Promise<void> {
  await mkdir(runRoot, { recursive: true });
  await cp(join(outDir, ".eve"), join(runRoot, ".eve"), { recursive: true });
  await writeFile(join(runRoot, "package.json"), '{"name":"runner","type":"module"}\n');
}
```

Install the same `eve` version and the app's dependencies into `runRoot/node_modules`. The runner then loads `agent-entry.mjs` from `runRoot/.eve/compile` as the agent's compiled entry.

The [portable bundle example](https://github.com/vercel/eve/tree/main/examples/portable-bundle) runs these steps end to end: it compiles an agent, copies the bundle into a fresh directory, and checks the format version and that no host path is in the entry.

## What a bundle contains

- `agent-entry.mjs`, the compiled agent, with every import a bare package specifier.
- `compile-metadata.json`, which records `bundleFormatVersion`.
- The discovery and diagnostics files, and `sandbox-prepared-artifacts.json` when sandboxes were prepared.

A path outside the app root, such as an extension installed in a hoisted `node_modules`, is written relative to its package, never as an absolute path. `compilePortableBundle` fails with an explicit error if the entry would still contain a host path, or if an extension imports an eve-internal module such as `eve/extensions/self-modification/local`. For `BUNDLE_FORMAT_VERSION = 1` compatibility across 1.x releases, framework contract imports (`zod`, `@opentelemetry/api`, `@opentelemetry/otlp-transformer`, `@vercel/otel`, `@vercel/connect`, and `@standard-schema/spec`) emitted from `eve` internals resolve through the frozen `eve/internal/compiled/*` compatibility shims.

## Check the format version

`BUNDLE_FORMAT_VERSION` changes only when the bundle layout changes in a way an older or newer eve cannot read. A bundle loads under any eve release with the same version. Under any other release, loading fails with `IncompatibleBundleFormatError`.

```ts
import { BUNDLE_FORMAT_VERSION, IncompatibleBundleFormatError } from "eve/bundle";

export function describeLoadFailure(error: unknown): string | undefined {
  if (!(error instanceof IncompatibleBundleFormatError)) return undefined;
  return `Recompile the bundle: it is format ${error.actualVersion ?? "none"} and this eve loads format ${BUNDLE_FORMAT_VERSION}.`;
}
```

Store `bundleFormatVersion` beside each stored bundle. After you upgrade eve, a version that no longer matches tells you to recompile before you load anything.
