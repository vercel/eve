import { execFile } from "node:child_process";
import { cp, mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { beforeAll, describe, it } from "vitest";

import type { ScenarioAppDescriptor } from "#testing/scenario-app.js";
import {
  EVE_ROUTE_PORTABILITY_DESCRIPTOR,
  DISCORD_ROUTE_PORTABILITY_DESCRIPTOR,
  GITHUB_ROUTE_PORTABILITY_DESCRIPTOR,
  SLACK_ROUTE_PORTABILITY_DESCRIPTOR,
  TEAMS_ROUTE_PORTABILITY_DESCRIPTOR,
  TELEGRAM_ROUTE_PORTABILITY_DESCRIPTOR,
  TWILIO_ROUTE_PORTABILITY_DESCRIPTOR,
} from "#testing/scenario-apps/index.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const runFile = promisify(execFile);
const createScratchDirectory = useTemporaryDirectories();
const createSharedDirectory = useTemporaryDirectories({ scope: "file" });
const EVE_PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const ROOT_TYPE_DEFINITIONS = fileURLToPath(
  new URL("../../../../node_modules/@types", import.meta.url),
);
const TSC_BIN_PATH = fileURLToPath(
  new URL("../../../../node_modules/typescript/bin/tsc", import.meta.url),
);
const COMPILED_VENDOR_TYPES = join(EVE_PACKAGE_ROOT, ".generated", "compiled");
const PORTABILITY_TEST_TIMEOUT_MS = 30_000;
const DECLARATION_EMIT_TIMEOUT_MS = 120_000;

interface PortabilityCase {
  readonly descriptor: ScenarioAppDescriptor;
  readonly include: readonly string[];
  readonly name: string;
  readonly packageExports: Record<string, { readonly types: string }>;
}

const PORTABILITY_CASES: readonly PortabilityCase[] = [
  {
    descriptor: {
      files: {
        "agent/vercel.ts": `import {
  withEve,
  type EveVercelAgentServiceContext,
  type EveVercelAgentServiceOverrides,
  type EveVercelConfig,
  type WithEveOptions,
} from "eve/vercel";

const config = {
  routes: [{ destination: { service: "web", type: "service" }, src: "^(.*)$" }],
  services: { web: { framework: "nextjs", root: "apps/web" } },
} satisfies EveVercelConfig;

const staticOptions = {
  service: {
    bindings: [{ type: "service", service: "api", format: "url", env: "BACKEND_URL" }],
    memory: 2048,
  },
} satisfies WithEveOptions;

const callbackOptions = {
  service: ({ name, serviceName }: EveVercelAgentServiceContext): EveVercelAgentServiceOverrides | undefined =>
    name === "support" ? { maxDuration: 60, memory: 2048, xService: serviceName } : undefined,
} satisfies WithEveOptions;

const invalidOverride: EveVercelAgentServiceOverrides = {
  // @ts-expect-error withEve owns framework
  framework: "nextjs",
};
void invalidOverride;
void callbackOptions;

export default withEve(config, staticOptions);
`,
      },
      name: "vercel-composer-public-api-portability",
    },
    include: ["src/public/vercel/index.ts"],
    name: "lets tsc typecheck withEve from the public Vercel subpath",
    packageExports: {
      "./vercel": {
        types: "./dist/src/public/vercel/index.d.ts",
      },
    },
  },
  {
    descriptor: {
      files: {
        "agent/sandbox.ts": `import { DefaultSandbox, defineSandbox } from "eve/sandbox";
import { defineSandboxProvider } from "eve/sandbox/provider";
import { DockerSandbox } from "eve/sandbox/docker";
import { HostSandbox } from "eve/sandbox/host";
import { JustBashSandbox } from "eve/sandbox/just-bash";
import { VercelSandbox } from "eve/sandbox/vercel";

const custom = defineSandboxProvider({
  name: "custom",
  environment() {
    return {
      async onSessionEnd() {},
      async prepare() { return null; },
      async resume() { throw new Error("unused"); },
      async start() { throw new Error("unused"); },
    };
  },
});
void custom.environment();

export const environment = process.env.VERCEL === "1"
  ? VercelSandbox.environment({ resources: { vcpus: 2 } })
  : DefaultSandbox.environment({ docker: { image: "ghcr.io/vercel/eve:latest" } });
async function verifyMutableNetworkCapability() {
  const sandbox = await DockerSandbox.dockerfile().open({ networkPolicy: "deny-all" });
  await sandbox.setNetworkPolicy("allow-all");
}
void verifyMutableNetworkCapability;
void DockerSandbox.image("ghcr.io/acme/agent:latest");
void HostSandbox.environment({ cwd: "/tmp", inheritEnv: false }).open({ cwd: "/tmp", env: { FOO: "bar", DROP: undefined } });
void JustBashSandbox.environment();

export default defineSandbox(() => environment.open());
`,
      },
      name: "sandbox-public-api-portability",
    },
    include: [
      "src/public/sandbox/index.ts",
      "src/public/sandbox/provider.ts",
      "src/public/sandbox/docker.ts",
      "src/public/sandbox/host.ts",
      "src/public/sandbox/just-bash.ts",
      "src/public/sandbox/vercel.ts",
    ],
    name: "lets tsc typecheck sandbox environments from nested subpath imports",
    packageExports: {
      "./sandbox": {
        types: "./dist/src/public/sandbox/index.d.ts",
      },
      "./sandbox/provider": {
        types: "./dist/src/public/sandbox/provider.d.ts",
      },
      "./sandbox/docker": {
        types: "./dist/src/public/sandbox/docker.d.ts",
      },
      "./sandbox/host": {
        types: "./dist/src/public/sandbox/host.d.ts",
      },
      "./sandbox/just-bash": {
        types: "./dist/src/public/sandbox/just-bash.d.ts",
      },
      "./sandbox/vercel": {
        types: "./dist/src/public/sandbox/vercel.d.ts",
      },
    },
  },
  {
    descriptor: {
      files: {
        "agent/memory/user.ts": `import { defineMemory } from "eve/memory";
import {
  fileMemory,
  inMemory,
  type MemoryDocumentBackend,
} from "eve/memory/file";
import { vercelBlob, type VercelBlobBackendOptions } from "eve/memory/file/vercel";

const blobOptions: VercelBlobBackendOptions = { prefix: "portable/memory" };
const backend: MemoryDocumentBackend = process.env.VERCEL
  ? vercelBlob(blobOptions)
  : inMemory();

export default defineMemory({
  provider: fileMemory({ backend, maxCharacters: 8_000 }),
  scope: "shared",
});
`,
      },
      name: "file-memory-public-api-portability",
    },
    include: [
      "src/public/memory/index.ts",
      "src/public/memory/file/index.ts",
      "src/public/memory/file/vercel.ts",
    ],
    name: "lets tsc typecheck file-memory providers and backends from public subpaths",
    packageExports: {
      "./memory": {
        types: "./dist/src/public/memory/index.d.ts",
      },
      "./memory/file": {
        types: "./dist/src/public/memory/file/index.d.ts",
      },
      "./memory/file/vercel": {
        types: "./dist/src/public/memory/file/vercel.d.ts",
      },
    },
  },
  {
    descriptor: SLACK_ROUTE_PORTABILITY_DESCRIPTOR,
    include: ["src/public/channels/slack/index.ts", "src/definitions/authoring/channel.ts"],
    name: "lets tsc typecheck a default-exported slackChannel without extra annotations",
    packageExports: {
      "./channels/slack": {
        types: "./dist/src/public/channels/slack/index.d.ts",
      },
    },
  },
  {
    descriptor: DISCORD_ROUTE_PORTABILITY_DESCRIPTOR,
    include: ["src/public/channels/discord/index.ts", "src/definitions/authoring/channel.ts"],
    name: "lets tsc typecheck a default-exported discordChannel without extra annotations",
    packageExports: {
      "./channels/discord": {
        types: "./dist/src/public/channels/discord/index.d.ts",
      },
    },
  },
  {
    descriptor: GITHUB_ROUTE_PORTABILITY_DESCRIPTOR,
    include: ["src/public/channels/github/index.ts", "src/definitions/authoring/channel.ts"],
    name: "lets tsc typecheck a default-exported githubChannel and callGitHubApi without extra annotations",
    packageExports: {
      "./channels/github": {
        types: "./dist/src/public/channels/github/index.d.ts",
      },
    },
  },
  {
    descriptor: TWILIO_ROUTE_PORTABILITY_DESCRIPTOR,
    include: ["src/public/channels/twilio/index.ts", "src/definitions/authoring/channel.ts"],
    name: "lets tsc typecheck a default-exported twilioChannel without extra annotations",
    packageExports: {
      "./channels/twilio": {
        types: "./dist/src/public/channels/twilio/index.d.ts",
      },
    },
  },
  {
    descriptor: TEAMS_ROUTE_PORTABILITY_DESCRIPTOR,
    include: ["src/public/channels/teams/index.ts", "src/definitions/authoring/channel.ts"],
    name: "lets tsc typecheck a default-exported teamsChannel without extra annotations",
    packageExports: {
      "./channels/teams": {
        types: "./dist/src/public/channels/teams/index.d.ts",
      },
    },
  },
  {
    descriptor: TELEGRAM_ROUTE_PORTABILITY_DESCRIPTOR,
    include: ["src/public/channels/telegram/index.ts", "src/definitions/authoring/channel.ts"],
    name: "lets tsc typecheck a default-exported telegramChannel without extra annotations",
    packageExports: {
      "./channels/telegram": {
        types: "./dist/src/public/channels/telegram/index.d.ts",
      },
    },
  },
  {
    descriptor: EVE_ROUTE_PORTABILITY_DESCRIPTOR,
    include: ["src/public/channels/auth.ts", "src/public/channels/eve.ts"],
    name: "lets tsc typecheck a default-exported eveChannel without extra annotations",
    packageExports: {
      "./channels/auth": {
        types: "./dist/src/public/channels/auth.d.ts",
      },
      "./channels/eve": {
        types: "./dist/src/public/channels/eve.d.ts",
      },
    },
  },
  {
    descriptor: {
      files: {
        "agent/agent.ts": `import { defineAgent, type AgentExperimentalDefinition } from "eve";

const base = {
  experimental: {} as AgentExperimentalDefinition,
  model: "openai/gpt-5",
};

export default defineAgent({
  ...base,
  experimental: { ...base.experimental },
});
`,
      },
      name: "agent-experimental-public-api-portability",
    },
    include: ["src/index.ts"],
    name: "lets tsc typecheck a default-exported defineAgent that spreads experimental without extra annotations",
    packageExports: {
      ".": {
        types: "./dist/src/index.d.ts",
      },
    },
  },
  {
    descriptor: {
      files: {
        "agent/agent.ts": `import { defineAgent, type AgentExperimentalDefinition } from "eve";

const base = {
  experimental: (Math.random() > 0.5 ? {} : undefined) as AgentExperimentalDefinition | undefined,
  model: "openai/gpt-5",
};

const agent = defineAgent(base);

export const keepsUndefined: undefined extends (typeof agent)["experimental"] ? true : false = true;

export default agent;
`,
      },
      name: "agent-experimental-undefined-public-api-portability",
    },
    include: ["src/index.ts"],
    name: "keeps undefined in the experimental type of a defineAgent whose experimental may be undefined",
    packageExports: {
      ".": {
        types: "./dist/src/index.d.ts",
      },
    },
  },
];

describe("public API declaration portability", () => {
  let emittedDistRoot: string;

  beforeAll(async () => {
    emittedDistRoot = await emitPublicDeclarations(
      [...new Set(PORTABILITY_CASES.flatMap((testCase) => testCase.include))],
      await createSharedDirectory("eve-public-api-portability-emit-"),
    );
  }, DECLARATION_EMIT_TIMEOUT_MS);

  for (const testCase of PORTABILITY_CASES) {
    it(
      testCase.name,
      async () => {
        await expectPortableFixtureToTypecheck(testCase, emittedDistRoot);
      },
      PORTABILITY_TEST_TIMEOUT_MS,
    );
  }
});

async function emitPublicDeclarations(
  include: readonly string[],
  scratchRoot: string,
): Promise<string> {
  const distRoot = join(scratchRoot, "dist");
  const emitTsconfigPath = join(scratchRoot, "tsconfig.emit.json");

  await writeFile(
    emitTsconfigPath,
    `${JSON.stringify(
      {
        extends: join(EVE_PACKAGE_ROOT, "tsconfig.json"),
        compilerOptions: {
          declaration: true,
          declarationMap: false,
          emitDeclarationOnly: true,
          noEmit: false,
          noEmitOnError: true,
          outDir: distRoot,
          rootDir: EVE_PACKAGE_ROOT,
          typeRoots: [ROOT_TYPE_DEFINITIONS],
        },
        include: include.map((path) => join(EVE_PACKAGE_ROOT, path)),
      },
      null,
      2,
    )}\n`,
  );

  await runFile(process.execPath, [TSC_BIN_PATH, "-p", emitTsconfigPath], {
    cwd: REPO_ROOT,
  });

  await copyCompiledVendorTypes(join(distRoot, "compiled"));
  return distRoot;
}

async function expectPortableFixtureToTypecheck(
  testCase: PortabilityCase,
  emittedDistRoot: string,
): Promise<void> {
  const scratchRoot = await createScratchDirectory("eve-public-api-portability-");
  const appRoot = join(scratchRoot, "app");
  const emittedPackageRoot = join(appRoot, "node_modules", "eve");
  const consumerTsconfigPath = join(appRoot, "tsconfig.json");

  await mkdir(emittedPackageRoot, { recursive: true });
  await writeFile(
    join(emittedPackageRoot, "package.json"),
    `${JSON.stringify(
      {
        name: "eve",
        type: "module",
        imports: {
          "#compiled/*": "./dist/compiled/*",
          "#*.js": "./dist/src/*.js",
        },
        exports: testCase.packageExports,
      },
      null,
      2,
    )}\n`,
  );
  await cp(emittedDistRoot, join(emittedPackageRoot, "dist"), { recursive: true });

  await mkdir(appRoot, { recursive: true });
  await writeDescriptorAppFiles({
    appRoot,
    descriptor: testCase.descriptor,
  });
  await writeFile(
    join(appRoot, "package.json"),
    `${JSON.stringify(
      {
        name: "public-api-portability-consumer",
        type: "module",
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    consumerTsconfigPath,
    `${JSON.stringify(
      {
        compilerOptions: {
          allowImportingTsExtensions: true,
          declaration: true,
          esModuleInterop: true,
          forceConsistentCasingInFileNames: true,
          lib: ["ES2024"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          noEmit: true,
          outDir: "dist",
          rootDir: ".",
          skipLibCheck: true,
          strict: true,
          target: "ES2024",
          typeRoots: [ROOT_TYPE_DEFINITIONS],
          types: ["node"],
          verbatimModuleSyntax: true,
        },
        include: ["agent/**/*.ts"],
      },
      null,
      2,
    )}\n`,
  );

  try {
    await runFile(process.execPath, [TSC_BIN_PATH, "-p", consumerTsconfigPath], {
      cwd: appRoot,
    });
  } catch (error) {
    const stdout =
      typeof error === "object" && error !== null && "stdout" in error ? String(error.stdout) : "";
    const stderr =
      typeof error === "object" && error !== null && "stderr" in error ? String(error.stderr) : "";
    const diagnostics = [stdout, stderr].filter(Boolean).join("\n") || String(error);
    throw new Error(`Portable consumer typecheck failed:\n${diagnostics}`, { cause: error });
  }
}

async function writeDescriptorAppFiles(input: {
  readonly appRoot: string;
  readonly descriptor: ScenarioAppDescriptor;
}): Promise<void> {
  for (const [relativePath, contents] of Object.entries(input.descriptor.files)) {
    const destinationPath = join(input.appRoot, relativePath);
    await mkdir(dirname(destinationPath), {
      recursive: true,
    });
    await writeFile(destinationPath, contents, "utf8");
  }
}

async function copyCompiledVendorTypes(destRoot: string): Promise<void> {
  await copyDtsRecursive(COMPILED_VENDOR_TYPES, destRoot);
}

async function copyDtsRecursive(src: string, dest: string): Promise<void> {
  await mkdir(dest, { recursive: true });
  const entries = await readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = join(src, entry.name);
    const destPath = join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDtsRecursive(srcPath, destPath);
    } else if (entry.name.endsWith(".d.ts")) {
      await cp(srcPath, destPath);
    }
  }
}
