import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  experimental: {
    turbopackDetectGlobalVirtualStore: true,
  },
};

export default nextConfig;
