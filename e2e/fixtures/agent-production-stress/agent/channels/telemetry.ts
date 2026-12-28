import { defineChannel, GET } from "eve/channels";
import { localDev, vercelOidc } from "eve/channels/auth";

import { readProcessTelemetry } from "../lib/telemetry";

const authenticators = [vercelOidc(), localDev()];

export default defineChannel({
  routes: [
    GET("/fixture-telemetry", async (request) => {
      let authorized = false;
      for (const authenticate of authenticators) {
        if ((await authenticate(request)) !== null) {
          authorized = true;
          break;
        }
      }
      if (!authorized) {
        return new Response("Unauthorized", { status: 401 });
      }
      const sessionId = new URL(request.url).searchParams.get("sessionId") ?? "";
      return Response.json(readProcessTelemetry(sessionId));
    }),
  ],
});
