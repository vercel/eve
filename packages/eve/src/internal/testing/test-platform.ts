import { appOf, runInApp } from "#context/app.js";
import { contextStorage } from "#context/container.js";
import { definePlatform, type PlatformFields } from "#platform/declaration.js";
import { createEntities, type Entities } from "#platform/entities.js";
import { selectProcessPlatform } from "#platform/process.js";
import { builtInHosts, processApp, type App } from "#runtime/app.js";
import { createLifetime } from "#runtime/lifetime.js";

type TestPlatformFields = Partial<PlatformFields<undefined>>;

export function testPlatform(fields: TestPlatformFields = {}) {
  return definePlatform({
    deployment: () => ({
      environment: () => undefined,
      deploymentId: () => undefined,
      host: () => undefined,
      scope: () => undefined,
    }),
    ...fields,
  });
}

export function testEntities(fields: TestPlatformFields = {}): Entities {
  return createEntities(testPlatform(fields), undefined);
}

export function testApp(input: { readonly platform?: Entities } = {}): App {
  return {
    platform: input.platform ?? testEntities(),
    hosts: builtInHosts(),
    lifetime: createLifetime(),
  };
}

export function inTestApp<T>(fn: () => T, app: App = testApp()): T {
  return appOf(contextStorage.getStore()) === undefined ? runInApp(app, fn) : fn();
}

export function startTestApp(app: App = testApp()): App {
  const started = processApp();
  started.platform = app.platform;
  started.started = app;
  selectProcessPlatform(testPlatform());
  return app;
}
