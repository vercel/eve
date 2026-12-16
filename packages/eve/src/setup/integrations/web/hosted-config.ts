import type { WebChatFramework } from "./framework.js";

const CURRENT_NEXT_CONFIG_BODY = `{
  experimental: {
    turbopackDetectGlobalVirtualStore: true,
  },
}`;

export function nextConfigVariants(render: (body: string) => string): readonly [string, string] {
  return [render(CURRENT_NEXT_CONFIG_BODY), render("{}")];
}

const NEXT_HOSTED_CONFIGS = nextConfigVariants(
  (body) => `import type { NextConfig } from "next";
import { withEve } from "eve/next";
import { fileURLToPath } from "node:url";

const nextConfig: NextConfig = ${body};
const eveRoot = fileURLToPath(new URL("../..", import.meta.url));

export default withEve(nextConfig, { eveRoot });
`,
);

const TANSTACK_HOSTED_VITE_CONFIG = `import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import tailwindcss from "@tailwindcss/vite";
import viteReact from "@vitejs/plugin-react";
import { eveTanStack } from "eve/tanstack";
import { nitro } from "nitro/vite";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const eveRoot = fileURLToPath(new URL("../..", import.meta.url));

export default defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [
    eveTanStack({ eveRoot }),
    tailwindcss(),
    tanstackStart({ srcDirectory: "app" }),
    viteReact(),
    nitro(),
  ],
});
`;

export const FRAMEWORK_HOSTED_CONFIGS = {
  next: { file: "next.config.ts", sources: NEXT_HOSTED_CONFIGS },
  tanstack: { file: "vite.config.ts", sources: [TANSTACK_HOSTED_VITE_CONFIG] as const },
} satisfies Record<WebChatFramework, { file: string; sources: readonly [string, ...string[]] }>;
