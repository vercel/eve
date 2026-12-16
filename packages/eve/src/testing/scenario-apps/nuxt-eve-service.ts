import type { ScenarioAppDescriptor } from "#testing/scenario-app.js";

const NUXT_VERSION = "^4.0.0";
const VUE_VERSION = "^3.5.0";

interface NuxtEveServiceDescriptorOptions {
  readonly installDependencies?: boolean;
  readonly remote?: string;
}

export function createNuxtEveServiceDescriptor(
  options: NuxtEveServiceDescriptorOptions = {},
): ScenarioAppDescriptor {
  const eveConfig =
    options.remote === undefined ? { eveRoot: "agent" } : { remote: options.remote };

  return {
    dependencies: {
      nuxt: NUXT_VERSION,
      vue: VUE_VERSION,
    },
    files: {
      ...(options.remote === undefined && {
        "agent/agent.mjs": `import { defineAgent } from "eve";

export default defineAgent({ model: "openai/gpt-5.4" });
`,
        "agent/instructions.md": "You are a test agent.\n",
      }),
      "app/app.vue": `<script setup lang="ts">
const { status } = useEveAgent();
</script>

<template>
  <main>eve nuxt deployment: {{ status }}</main>
</template>
`,
      "nuxt.config.ts": `export default defineNuxtConfig({
  compatibilityDate: "2026-05-27",
  eve: ${JSON.stringify(eveConfig)},
  modules: ["eve/nuxt"],
  telemetry: false,
});
`,
      "pnpm-workspace.yaml": "minimumReleaseAge: 0\n",
    },
    installDependencies: options.installDependencies,
    name: options.remote === undefined ? "nuxt-eve-service" : "nuxt-eve-remote",
  };
}
