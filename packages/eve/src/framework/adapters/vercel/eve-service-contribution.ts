import { createHash } from "node:crypto";
import { join } from "node:path";

import {
  EVE_INTERNAL_AGENT_WORKSPACE_MEMBER_ENV,
  EVE_INTERNAL_BUILD_OUTPUT_DIRECTORY_ENV,
  EVE_INTERNAL_HOST_BUILD_OUTPUT_DIRECTORY_ENV,
} from "#internal/application/build-output-environment.js";
import { EVE_ROUTE_PREFIX } from "#protocol/routes.js";
import { createEveVercelRoutePathBlockRoute, joinEveRoutePath } from "#shared/eve-route-path.js";
import {
  EVE_PUBLIC_ROUTE_PREFIX_ENV,
  normalizePublicRoutePrefix,
} from "#shared/public-route-prefix.js";
import {
  quoteVercelShellArgument,
  toVercelRelativePath,
} from "#framework/adapters/vercel/build-command.js";
import {
  assertValidVercelServiceName,
  isValidVercelServiceName,
  MAX_VERCEL_SERVICE_NAME_LENGTH,
} from "#framework/adapters/vercel/vercel-service-name.js";
import type {
  GeneratedVercelServiceConfig,
  VercelRouteConfig,
} from "#framework/adapters/vercel/vercel-services-config.js";

const EVE_VERCEL_SERVICES_DIRECTORY = ".eve/vercel-services";

export interface EveVercelAgentTarget {
  readonly appRoot: string;
  readonly buildCommand: string;
  readonly devCommand?: string;
  readonly name?: string;
  readonly publicRoutePrefix: string;
  readonly workspaceMember?: boolean;
}

export interface EveVercelBuildTarget {
  readonly hostOutputDirectory: string;
  readonly projectRoot: string;
}

interface EveVercelServiceContribution {
  readonly homeRouteSrc: string | undefined;
  readonly rootDirectory: string;
  readonly routePathBlockRoute: VercelRouteConfig;
  readonly routeSrc: string;
  readonly service: GeneratedVercelServiceConfig;
  readonly serviceName: string;
}

function createServiceNameHash(value: string): string {
  return [...createHash("sha256").update(value).digest().subarray(0, 10)]
    .map((byte) => String.fromCharCode(97 + (byte % 26)))
    .join("");
}

export function createEveServiceName(name: string | undefined): string {
  if (name === undefined) return "eve";
  const directName = `eve-${name}`;
  if (isValidVercelServiceName(directName)) return directName;

  const suffix = createServiceNameHash(name);
  const readableName = name.replace(/[^a-z_-]+/g, "-").replace(/^[^a-z]+|[^a-z]+$/g, "") || "agent";
  const readableLength = MAX_VERCEL_SERVICE_NAME_LENGTH - "eve--".length - suffix.length;
  const readable = readableName.slice(0, readableLength).replace(/[^a-z]+$/g, "") || "agent";
  const serviceName = `eve-${readable}-${suffix}`;
  assertValidVercelServiceName(serviceName, "Generated eve service name");
  return serviceName;
}

function escapeVercelRouteLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function resolveEveServiceProtocolPrefix(publicRoutePrefix: string): string {
  if (publicRoutePrefix.length === 0) return EVE_ROUTE_PREFIX;
  const prefix = publicRoutePrefix.startsWith("/") ? publicRoutePrefix : `/${publicRoutePrefix}`;
  return joinEveRoutePath(prefix, EVE_ROUTE_PREFIX);
}

export function createEveServiceRouteSrc(publicRoutePrefix: string): string {
  return `^${escapeVercelRouteLiteral(resolveEveServiceProtocolPrefix(publicRoutePrefix))}/(.*)$`;
}

export function createEveRoutePathBlockRoute(publicRoutePrefix: string): VercelRouteConfig {
  return createEveVercelRoutePathBlockRoute(resolveEveServiceProtocolPrefix(publicRoutePrefix));
}

export function createEveRequestPathRoute(routeSrc: string): VercelRouteConfig {
  return {
    src: routeSrc,
    transforms: [{ args: `${EVE_ROUTE_PREFIX}/$1`, op: "set", type: "request.path" }],
  };
}

export function createEveHomeRouteSrc(publicRoutePrefix: string): string | undefined {
  if (publicRoutePrefix.length === 0) return undefined;
  const prefix = publicRoutePrefix.startsWith("/") ? publicRoutePrefix : `/${publicRoutePrefix}`;
  return `^${escapeVercelRouteLiteral(prefix)}/?$`;
}

function createEveHomePathRoute(publicRoutePrefix: string): VercelRouteConfig | undefined {
  const src = createEveHomeRouteSrc(publicRoutePrefix);
  return src === undefined
    ? undefined
    : { src, transforms: [{ args: "/", op: "set", type: "request.path" }] };
}

export function createEvePublicRoute(serviceName: string, routeSrc: string): VercelRouteConfig {
  return { destination: { service: serviceName, type: "service" }, src: routeSrc };
}

function createIsolatedService(input: {
  readonly agent: EveVercelAgentTarget;
  readonly hostOutputDirectory: string;
  readonly projectRoot: string;
  readonly serviceName: string;
}): {
  readonly buildCommand: string;
  readonly devCommand?: string;
  readonly root: string;
  readonly rootDirectory: string;
} {
  const rootDirectory = join(input.projectRoot, EVE_VERCEL_SERVICES_DIRECTORY, input.serviceName);
  const outputDirectory = join(rootDirectory, ".vercel", "output");
  const prefix = normalizePublicRoutePrefix(input.agent.publicRoutePrefix);
  const prefixExport =
    prefix === undefined
      ? ""
      : ` && export ${EVE_PUBLIC_ROUTE_PREFIX_ENV}=${quoteVercelShellArgument(prefix)}`;
  const workspaceMemberExport =
    input.agent.workspaceMember === true
      ? ` && export ${EVE_INTERNAL_AGENT_WORKSPACE_MEMBER_ENV}=1`
      : "";

  const appRoot = quoteVercelShellArgument(
    toVercelRelativePath(rootDirectory, input.agent.appRoot),
  );
  const isolated: {
    buildCommand: string;
    devCommand?: string;
    root: string;
    rootDirectory: string;
  } = {
    buildCommand: `cd ${appRoot} && export ${EVE_INTERNAL_BUILD_OUTPUT_DIRECTORY_ENV}=${quoteVercelShellArgument(toVercelRelativePath(input.agent.appRoot, outputDirectory))} && export ${EVE_INTERNAL_HOST_BUILD_OUTPUT_DIRECTORY_ENV}=${quoteVercelShellArgument(toVercelRelativePath(input.agent.appRoot, input.hostOutputDirectory))}${prefixExport}${workspaceMemberExport} && ${input.agent.buildCommand}`,
    root: toVercelRelativePath(input.projectRoot, rootDirectory),
    rootDirectory,
  };
  if (input.agent.devCommand !== undefined) {
    isolated.devCommand = `cd ${appRoot}${prefixExport}${workspaceMemberExport} && ${input.agent.devCommand}`;
  }
  return isolated;
}

export function compileEveVercelService(input: {
  readonly agent: EveVercelAgentTarget;
  readonly target: EveVercelBuildTarget;
}): EveVercelServiceContribution {
  const serviceName = createEveServiceName(input.agent.name);
  const routeSrc = createEveServiceRouteSrc(input.agent.publicRoutePrefix);
  const routePathBlockRoute = createEveRoutePathBlockRoute(input.agent.publicRoutePrefix);
  const homeRouteSrc =
    input.agent.workspaceMember === true
      ? createEveHomeRouteSrc(input.agent.publicRoutePrefix)
      : undefined;
  const homeRoute =
    input.agent.workspaceMember === true
      ? createEveHomePathRoute(input.agent.publicRoutePrefix)
      : undefined;
  const isolated = createIsolatedService({
    agent: input.agent,
    hostOutputDirectory: input.target.hostOutputDirectory,
    projectRoot: input.target.projectRoot,
    serviceName,
  });

  const baseService = {
    buildCommand: isolated.buildCommand,
    devCommand: isolated.devCommand,
    framework: "eve" as const,
    outputDirectory: ".vercel/output" as const,
    root: isolated.root,
    routes: [...(homeRoute === undefined ? [] : [homeRoute]), createEveRequestPathRoute(routeSrc)],
  };
  const service =
    input.agent.publicRoutePrefix.length > 0
      ? { ...baseService, routePrefix: input.agent.publicRoutePrefix }
      : baseService;
  return {
    homeRouteSrc,
    rootDirectory: isolated.rootDirectory,
    routePathBlockRoute,
    routeSrc,
    service,
    serviceName,
  };
}
