import { defineChannel, GET, HEAD } from "#definitions/authoring/channel.js";
import { buildHomePageResponse } from "#eve-channel/home-page.js";
import { readHomeRouteMetadata } from "#channel/route-context.js";

const respond = async (request: Request, args: Parameters<typeof readHomeRouteMetadata>[0]) =>
  buildHomePageResponse(readHomeRouteMetadata(args) ?? { agentName: "eve" }, request);

export default defineChannel({
  routes: [GET("/", respond), HEAD("/", respond)],
});
