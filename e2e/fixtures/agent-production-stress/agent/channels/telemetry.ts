import { defineChannel, GET } from "eve/channels";

import { readProcessTelemetry } from "../lib/telemetry";

export default defineChannel({
  routes: [
    GET("/fixture-telemetry", async (request) => {
      const sessionId = new URL(request.url).searchParams.get("sessionId") ?? "";
      return Response.json(readProcessTelemetry(sessionId));
    }),
  ],
});
