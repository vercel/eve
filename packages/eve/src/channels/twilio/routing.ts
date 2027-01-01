import { publicRoutePath } from "#channel/public-route-path.js";
import { createLogger } from "#context/logging.js";
import type { TwilioChannelConfig } from "#channels/twilio/twilioChannel.js";
import { verifyTwilioRequest } from "#channels/twilio/verify.js";

const log = createLogger("twilio.channel");

export interface TwilioRoutes {
  readonly messages: string;
  readonly transcription: string;
  readonly voice: string;
}

type TwilioVerifyResult = {
  readonly body: string;
  readonly params: URLSearchParams;
} | null;

export function buildTwilioRoutes(baseRoute: string): TwilioRoutes {
  const base = baseRoute.endsWith("/") ? baseRoute.slice(0, -1) : baseRoute;
  return {
    messages: `${base}/messages`,
    transcription: `${base}/voice/transcription`,
    voice: `${base}/voice`,
  };
}

export async function verifyTwilioInbound(
  req: Request,
  config: TwilioChannelConfig,
): Promise<TwilioVerifyResult> {
  try {
    return await verifyTwilioRequest(req, {
      authToken: config.credentials?.authToken,
      webhookUrl: config.webhookUrl,
    });
  } catch (error) {
    log.warn("twilio inbound verification failed", { error });
    return null;
  }
}

export async function buildTwilioActionUrl(
  request: Request,
  config: TwilioChannelConfig,
  route: string,
): Promise<string> {
  const base =
    typeof config.publicBaseUrl === "function"
      ? await config.publicBaseUrl(request)
      : config.publicBaseUrl;
  if (base) {
    const url = new URL(base);
    url.pathname = publicRoutePath(route, url.pathname === "/" ? undefined : url.pathname);
    url.search = "";
    url.hash = "";
    return url.toString();
  }

  const url = new URL(request.url);
  url.pathname = publicRoutePath(route);
  url.search = "";
  url.hash = "";
  return url.toString();
}
