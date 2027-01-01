import { defineChannel, GET } from "eve/channels";

import { readAuditedModelCalls } from "../lib/request-audit";

export default defineChannel({
  routes: [
    GET("/request-audit", async (request) => {
      const sessionId = new URL(request.url).searchParams.get("sessionId") ?? "";
      return Response.json(readAuditedModelCalls(sessionId));
    }),
  ],
});
