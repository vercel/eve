import { describe, expectTypeOf, it } from "vitest";
import type { SlackApiResponse as UpstreamSlackApiResponse } from "@chat-adapter/slack/api";
import type { SlackWebhookVerifier as UpstreamSlackWebhookVerifier } from "@chat-adapter/slack/webhook";
import type {
  TwilioApiResponse as UpstreamTwilioApiResponse,
  TwilioFetch as UpstreamTwilioFetch,
} from "@chat-adapter/twilio/api";
import type { TwilioGatherSpeechResponseOptions as UpstreamTwilioGatherOptions } from "@chat-adapter/twilio/voice";
import type { TwilioMediaPayload as UpstreamTwilioMediaPayload } from "@chat-adapter/twilio/webhook";
import type { ConnectionProtocol as UpstreamConnectionProtocol } from "@eve/catalog";
import type { createLinqAdapter } from "@linqapp/chat-sdk-adapter";
import type { iMessageAdapter as UpstreamPhotonAdapter } from "@photon-ai/chat-adapter-imessage";
import type { JWTPayload as UpstreamJwtPayload } from "jose";

import type { LinqAdapter } from "#channels/linq/linqChannel.js";
import type { PhotonIMessageAdapter } from "#channels/photon/photonIMessageChannel.js";
import type { SlackApiResponse } from "#channels/slack/api.js";
import type { SlackWebhookVerifier } from "#channels/slack/verify.js";
import type { TeamsJwtPayload } from "#channels/teams/verify.js";
import type { TwilioApiResponse, TwilioFetch } from "#channels/twilio/api.js";
import type { TwilioMediaPayload } from "#channels/twilio/inbound.js";
import type { TwilioGatherTwimlOptions } from "#channels/twilio/twiml.js";
import type { ConnectionProtocol } from "#setup/scaffold/connections/catalog.js";

describe("eve-owned public channel and catalog types", () => {
  it("remain assignable from upstream vendor types", () => {
    expectTypeOf<UpstreamJwtPayload>().toExtend<TeamsJwtPayload>();
    expectTypeOf<UpstreamConnectionProtocol>().toEqualTypeOf<ConnectionProtocol>();
    expectTypeOf<UpstreamSlackApiResponse>().toEqualTypeOf<SlackApiResponse>();
    expectTypeOf<UpstreamSlackWebhookVerifier>().toEqualTypeOf<SlackWebhookVerifier>();
    expectTypeOf<UpstreamTwilioApiResponse>().toEqualTypeOf<TwilioApiResponse>();
    expectTypeOf<UpstreamTwilioFetch>().toEqualTypeOf<TwilioFetch>();
    expectTypeOf<UpstreamTwilioGatherOptions>().toEqualTypeOf<TwilioGatherTwimlOptions>();
    expectTypeOf<UpstreamTwilioMediaPayload>().toEqualTypeOf<TwilioMediaPayload>();
    expectTypeOf<ReturnType<typeof createLinqAdapter>>().toExtend<LinqAdapter>();
    expectTypeOf<UpstreamPhotonAdapter>().toExtend<PhotonIMessageAdapter>();
  });
});
