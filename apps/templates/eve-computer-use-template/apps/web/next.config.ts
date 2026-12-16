import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: {
    useTypeScriptCli: true,
    turbopackDetectGlobalVirtualStore: true,
  },
};

export default nextConfig;
