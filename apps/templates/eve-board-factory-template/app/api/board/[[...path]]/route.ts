import { factory } from "./factory";
import { acceptsWebhook } from "./github";

// What Vercel's API sends this deployment: the wake-ups that run the board's watchers and sync, and
// the platforms' webhooks. The board itself is configured in factory.ts.

export const maxDuration = 300;

export const GET = factory.fetch;

export async function POST(request: Request) {
  if (
    new URL(request.url).pathname === "/api/board/webhooks/github" &&
    !(await acceptsWebhook(request))
  ) {
    return Response.json({ ignored: true });
  }
  return factory.fetch(request);
}
