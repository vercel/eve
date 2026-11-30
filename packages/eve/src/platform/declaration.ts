import type { DurableEngine } from "#execution/durable.js";
import type { Lifetime } from "#runtime/lifetime.js";
import type {
  Build,
  Compute,
  Deployment,
  Identity,
  ModelCredentials,
  Network,
  PlatformApp,
  Storage,
  Telemetry,
  Triggers,
} from "#platform/entities.js";

export interface PlatformFields<Context> {
  context?(lifetime?: Lifetime): Context | Promise<Context>;
  deployment(app: PlatformApp, context: Context): Deployment;
  durable?(context?: Context): DurableEngine<Context> | undefined;
  triggers?(app: PlatformApp, context: Context): Triggers | undefined;
  compute?(app: PlatformApp, context: Context): Compute;
  storage?(app: PlatformApp, context: Context): Storage;
  identity?(app: PlatformApp, context: Context): Identity;
  network?(app: PlatformApp, context: Context): Network;
  telemetry?(app: PlatformApp, context: Context): Telemetry;
  models?(app: PlatformApp, context: Context): ModelCredentials;
  build?: Build;
}

const DECLARATION: unique symbol = Symbol.for("eve.platform-declaration");
const vercelBuildDeclarations = new WeakSet<object>();

/**
 * A platform declaration from {@link definePlatform}, exported as the default export of
 * `agent/platform.ts` (or `platform.ts` in flat projects).
 */
export interface PlatformDeclarationHandle {
  readonly [DECLARATION]: true;
}

export type PlatformDeclaration<Context = undefined> = Readonly<PlatformFields<Context>> &
  PlatformDeclarationHandle;

export function definePlatform<Context = undefined>(
  fields: PlatformFields<Context>,
  options?: { readonly inheritsVercelBuild?: boolean },
): PlatformDeclaration<Context> {
  const declaration = Object.freeze({ ...fields, [DECLARATION]: true as const });
  if (options?.inheritsVercelBuild === true) {
    vercelBuildDeclarations.add(declaration);
  }
  return declaration;
}

export function inheritsVercelBuild(value: unknown): boolean {
  return typeof value === "object" && value !== null && vercelBuildDeclarations.has(value);
}

export function isPlatformDeclaration(value: unknown): value is PlatformDeclaration<unknown> {
  return typeof value === "object" && value !== null && Object.hasOwn(value, DECLARATION);
}
