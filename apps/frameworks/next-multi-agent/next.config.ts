import type { NextConfig } from "next";
import { withEve } from "eve/next";
import { turbopackAdditionalRoots } from "../../../scripts/turbopack-roots.mjs";

const nextConfig: NextConfig = {
  experimental: { turbopackAdditionalRoots: turbopackAdditionalRoots(import.meta.dirname) },
};

export default withEve(nextConfig);
