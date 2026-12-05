import { definePlatform } from "#platform/declaration.js";
import { vercelBuild } from "#platform/vercel/build.js";
import { vercelRuntimeFields } from "#platform/vercel/runtime-declaration.js";

export default definePlatform({
  ...vercelRuntimeFields,
  build: vercelBuild,
});
