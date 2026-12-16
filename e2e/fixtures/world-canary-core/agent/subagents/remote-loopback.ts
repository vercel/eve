import { defineRemoteAgent } from "eve";

import { ROUTER_AUTH_HEADER } from "../constants.js";

export default defineRemoteAgent({
  description: "Remote loopback agent for canary principal-forwarding verification.",
  forwardPrincipal: true,
  headers: () => {
    const headers: Record<string, string> = {
      authorization: ROUTER_AUTH_HEADER,
    };
    const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
    if (bypass !== undefined && bypass !== "") {
      headers["x-vercel-protection-bypass"] = bypass;
    }
    return headers;
  },
  url: () =>
    process.env.VERCEL_URL !== undefined && process.env.VERCEL_URL !== ""
      ? `https://${process.env.VERCEL_URL}`
      : (process.env.WORKFLOW_LOCAL_BASE_URL ?? "http://127.0.0.1:3000"),
});
