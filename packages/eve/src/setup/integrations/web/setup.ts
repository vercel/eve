import { join } from "node:path";

import semver from "#compiled/semver/index.js";
import type { RegistrySetupCompletion } from "#setup/registry-setup-protocol.js";
import type { VercelProjectReference } from "#setup/project-resolution.js";
import type { PackageManagerKind } from "#setup/package-manager.js";
import { WEB_APP_TANSTACK_TEMPLATE_FILES } from "#setup/scaffold/create/web-template.js";
import { installScaffoldDependencies } from "../shared/scaffold.js";
import { prepareWebAuthScaffold } from "./auth-scaffold.js";
import { WEB_AUTHENTICATION_QUESTION } from "./auth-options.js";
import { detectWebChatFramework, type WebChatFramework } from "./framework.js";
import { FRAMEWORK_HOSTED_CONFIGS, nextConfigVariants } from "./hosted-config.js";
import {
  defaultWebChatHostingDeps,
  peerServiceVercelConfig,
  prepareWebChatHosting,
  readFileOwnership,
  resolveWebChatProject,
  runScriptCommand,
  type WebChatHostingDeps,
} from "./hosting.js";
import { provisionWebChatAuth } from "./provision-auth.js";
import {
  defineSetupIntegration,
  type SetupApplyContext,
  type SetupPrepareContext,
} from "../types.js";

const NEXT_GLOBAL_VIRTUAL_STORE_MIN_VERSION = "16.5.0";
const NEXT_GLOBAL_VIRTUAL_STORE_RANGE = `>=${NEXT_GLOBAL_VIRTUAL_STORE_MIN_VERSION}`;

const PEER_SERVICE_NEXT_CONFIGS = nextConfigVariants(
  (body) => `import type { NextConfig } from "next";

const nextConfig: NextConfig = ${body};

export default nextConfig;
`,
);
const REGISTRY_NEXT_CONFIGS = nextConfigVariants(
  (body) => `import type { NextConfig } from "next";
import { withEve } from "eve/next";

const nextConfig: NextConfig = ${body};

export default withEve(nextConfig);
`,
);
const NEXT_PEER_SERVICE_VERCEL_CONFIG = peerServiceVercelConfig(
  "nextjs",
  "node ../../node_modules/next/dist/bin/next build",
);
const LEGACY_NEXT_PEER_SERVICE_VERCEL_CONFIG = `import { withEve } from "eve/vercel";

export default await withEve({
  services: {
    web: { framework: "nextjs", root: "apps/web" },
  },
  routes: [
    { src: "^(.*)$", destination: { type: "service", service: "web" } },
  ],
});
`;

const TANSTACK_REGISTRY_VITE_CONFIG = WEB_APP_TANSTACK_TEMPLATE_FILES["vite.config.ts"];
const TANSTACK_PEER_SERVICE_VERCEL_CONFIG = peerServiceVercelConfig(
  "tanstack-start",
  "node ../../node_modules/vite/bin/vite.js build",
);

const INSTALLER_VERCEL_CONFIGS = [
  NEXT_PEER_SERVICE_VERCEL_CONFIG,
  LEGACY_NEXT_PEER_SERVICE_VERCEL_CONFIG,
  TANSTACK_PEER_SERVICE_VERCEL_CONFIG,
];

export interface WebSetupDeps extends WebChatHostingDeps {
  prepareWebAuthScaffold: typeof prepareWebAuthScaffold;
  provisionWebChatAuth: typeof provisionWebChatAuth;
  installScaffoldDependencies: typeof installScaffoldDependencies;
}

const defaultWebSetupDeps: WebSetupDeps = {
  ...defaultWebChatHostingDeps,
  prepareWebAuthScaffold,
  provisionWebChatAuth,
  installScaffoldDependencies,
};

interface WebSetupPlan {
  framework: WebChatFramework;
  hosting: WebChatFramework | "vercel";
  packageManager: PackageManagerKind;
  authProject?: VercelProjectReference;
  rootWebChat?: boolean;
}

async function hostsAgentInApp(
  framework: WebChatFramework,
  webRoot: string,
  deps: WebSetupDeps,
): Promise<boolean> {
  const { file, sources } = FRAMEWORK_HOSTED_CONFIGS[framework];
  return (await readFileOwnership(join(webRoot, file), sources, deps)) === "installer";
}

export async function prepareWebSetup(
  context: SetupPrepareContext,
  deps: WebSetupDeps = defaultWebSetupDeps,
): Promise<WebSetupPlan> {
  const project = await resolveWebChatProject(context.appRoot, deps);
  const webAppRoot = join(project.environmentRoot, "apps", "web");
  const framework = (await detectWebChatFramework(webAppRoot, deps.pathExists)) ?? "next";
  const rootWebChat =
    framework === "next" &&
    (await deps.pathExists(join(project.environmentRoot, "app", "eve-agent.ts"))) &&
    !(await deps.pathExists(join(webAppRoot, "app", "eve-agent.ts")));
  const canHostInApp = framework === "next" || project.agentName === undefined;
  const hosting =
    rootWebChat || (canHostInApp && (await hostsAgentInApp(framework, webAppRoot, deps)))
      ? framework
      : "vercel";
  const authentication =
    framework === "next" ? await context.asker.ask(WEB_AUTHENTICATION_QUESTION) : "custom";
  const authProject =
    authentication === "vercel"
      ? await context.resolveVercelProject("Web Chat sign-in")
      : undefined;
  const plan: WebSetupPlan = {
    framework,
    hosting,
    packageManager: (await deps.detectPackageManager(project.environmentRoot)).kind,
  };
  if (authProject !== undefined) plan.authProject = authProject;
  if (rootWebChat) plan.rootWebChat = true;
  return plan;
}

async function supportsGlobalVirtualStoreNextVersion(
  roots: readonly string[],
  deps: WebSetupDeps,
): Promise<boolean | undefined> {
  const readJson = async (path: string) => {
    if (!(await deps.pathExists(path))) return undefined;
    try {
      return JSON.parse(await deps.readTextFile(path)) as {
        version?: unknown;
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      };
    } catch {
      return undefined;
    }
  };
  for (const root of roots) {
    const installed = await readJson(join(root, "node_modules", "next", "package.json"));
    if (typeof installed?.version === "string") {
      const parsed = semver.valid(installed.version);
      if (parsed !== null) return semver.gte(parsed, NEXT_GLOBAL_VIRTUAL_STORE_MIN_VERSION);
    }
  }
  for (const root of roots) {
    const manifest = await readJson(join(root, "package.json"));
    const raw = manifest?.dependencies?.next ?? manifest?.devDependencies?.next;
    if (typeof raw !== "string" || raw.trim().length === 0) continue;
    const range = semver.validRange(raw);
    if (range !== null) {
      return semver.subset(range, NEXT_GLOBAL_VIRTUAL_STORE_RANGE, { includePrerelease: true });
    }
  }
  return undefined;
}

async function hostConfig(
  plan: WebSetupPlan,
  webRoot: string,
  environmentRoot: string,
  deps: WebSetupDeps,
) {
  const vercelServices = plan.hosting === "vercel";
  if (plan.framework === "tanstack") {
    const { file, sources } = FRAMEWORK_HOSTED_CONFIGS.tanstack;
    return {
      path: join(webRoot, file),
      source: vercelServices ? TANSTACK_REGISTRY_VITE_CONFIG : sources[0],
      owned: [TANSTACK_REGISTRY_VITE_CONFIG, ...sources],
    };
  }
  const { file, sources: hostedNextConfigs } = FRAMEWORK_HOSTED_CONFIGS.next;
  const path = join(webRoot, file);
  const targetConfigs = vercelServices
    ? PEER_SERVICE_NEXT_CONFIGS
    : plan.rootWebChat
      ? REGISTRY_NEXT_CONFIGS
      : hostedNextConfigs;
  const legacyConfigs = [
    REGISTRY_NEXT_CONFIGS[1],
    hostedNextConfigs[1],
    PEER_SERVICE_NEXT_CONFIGS[1],
  ];
  const roots = webRoot === environmentRoot ? [webRoot] : [webRoot, environmentRoot];
  const supported = await supportsGlobalVirtualStoreNextVersion(roots, deps);
  const useLegacy =
    supported !== undefined
      ? !supported
      : (await readFileOwnership(path, legacyConfigs, deps)) === "installer";
  return {
    path,
    source: targetConfigs[useLegacy ? 1 : 0],
    owned: [...REGISTRY_NEXT_CONFIGS, ...hostedNextConfigs, ...PEER_SERVICE_NEXT_CONFIGS],
  };
}

export async function applyWebSetup(
  plan: WebSetupPlan,
  context: SetupApplyContext,
  deps: WebSetupDeps = defaultWebSetupDeps,
) {
  const project = await resolveWebChatProject(context.appRoot, deps);
  const webRoot = plan.rootWebChat
    ? project.environmentRoot
    : join(project.environmentRoot, "apps", "web");
  const writeAuth =
    plan.authProject === undefined
      ? undefined
      : await deps.prepareWebAuthScaffold({
          environmentRoot: project.environmentRoot,
          agentAppRoot: project.agentAppRoot,
          webRoot,
          force: context.force,
        });
  const vercelServices = plan.hosting === "vercel";
  const vercelConfig =
    plan.framework === "tanstack"
      ? TANSTACK_PEER_SERVICE_VERCEL_CONFIG
      : NEXT_PEER_SERVICE_VERCEL_CONFIG;
  const writeHosting = await prepareWebChatHosting(
    {
      project,
      webRoot,
      force: context.force,
      writeChannel: writeAuth === undefined,
      hostConfig: await hostConfig(plan, webRoot, project.environmentRoot, deps),
      vercelServices,
      vercelConfigs: [
        vercelConfig,
        ...INSTALLER_VERCEL_CONFIGS.filter((config) => config !== vercelConfig),
      ],
    },
    deps,
  );
  await writeHosting();
  const startScript = vercelServices ? "dev:all" : plan.rootWebChat ? "dev" : "dev:web";
  if (plan.authProject !== undefined && writeAuth !== undefined) {
    await deps.provisionWebChatAuth(plan.authProject, context.signal);
    context.signal?.throwIfAborted();
    await writeAuth();
    await deps.installScaffoldDependencies({
      changed: true,
      log: context.presenter.log,
      projectPath: project.environmentRoot,
      signal: context.signal,
    });
    context.presenter.log.success("Configured Sign in with Vercel for this project's team");
    context.presenter.nextSteps([
      "Local setup is complete. Run `eve deploy` to publish these changes. Production and preview credentials are configured.",
      "Local development continues to use localDev() without signing in.",
    ]);
  }
  context.presenter.log.success("Configured channel: web");
  const completion: RegistrySetupCompletion = {
    facts: [
      {
        label: "",
        value: `Start locally with \`${runScriptCommand(plan.packageManager, startScript)}\`.`,
      },
    ],
  };
  if (plan.authProject !== undefined) completion.deploymentRequired = true;
  return completion;
}

export const WEB_SETUP = defineSetupIntegration({
  kind: "web",
  label: "Web Chat",
  hint: "Browser-based chat interface",
  prepare: prepareWebSetup,
  apply: applyWebSetup,
});
