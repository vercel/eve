import { defineChannel, GET } from "eve/channels";

import { readSessionTelemetry } from "../lib/telemetry";

export default defineChannel({
  routes: [
    GET("/fixture-telemetry", async (request) => {
      const sessionId = new URL(request.url).searchParams.get("sessionId") ?? "";
      return Response.json(readSessionTelemetry(sessionId));
    }),
  ],
});
