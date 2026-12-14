import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  experimental: {
    turbopackDetectGlobalVirtualStore: true,
  },
};

export default nextConfig;
