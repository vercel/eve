import type { WebChatFramework } from "./framework.js";

export const NEXT_HOSTED_CONFIG = `import type { NextConfig } from "next";
import { withEve } from "eve/next";
import { fileURLToPath } from "node:url";

const nextConfig: NextConfig = {
  experimental: {
    turbopackDetectGlobalVirtualStore: true,
  },
};
const eveRoot = fileURLToPath(new URL("../..", import.meta.url));

export default withEve(nextConfig, { eveRoot });
`;

export const LEGACY_NEXT_HOSTED_CONFIG = `import type { NextConfig } from "next";
import { withEve } from "eve/next";
import { fileURLToPath } from "node:url";

const nextConfig: NextConfig = {};
const eveRoot = fileURLToPath(new URL("../..", import.meta.url));

export default withEve(nextConfig, { eveRoot });
`;

export const TANSTACK_HOSTED_VITE_CONFIG = `import { tanstackStart } from "@tanstack/react-start/plugin/vite";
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

export const FRAMEWORK_HOSTED_CONFIGS: Record<
  WebChatFramework,
  { file: string; source: string; sources: readonly string[] }
> = {
  next: {
    file: "next.config.ts",
    source: NEXT_HOSTED_CONFIG,
    sources: [NEXT_HOSTED_CONFIG, LEGACY_NEXT_HOSTED_CONFIG],
  },
  tanstack: {
    file: "vite.config.ts",
    source: TANSTACK_HOSTED_VITE_CONFIG,
    sources: [TANSTACK_HOSTED_VITE_CONFIG],
  },
};
