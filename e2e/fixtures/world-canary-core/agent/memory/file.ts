import { defineMemory } from "eve/memory";
import { fileMemory, inMemory } from "eve/memory/file";

const provider = process.env.VERCEL
  ? fileMemory()
  : fileMemory({
      backend: inMemory(),
    });

export default defineMemory({
  description: "Header-gated bounded file memory for the world canary.",
  provider,
  scope: ({ session }) => {
    if (session.auth.current?.attributes["canaryMemory"] !== "1") return null;
    return (
      process.env.VERCEL_DEPLOYMENT_ID?.trim() ||
      process.env.VERCEL_URL?.trim() ||
      "local-world-canary-memory"
    );
  },
});
