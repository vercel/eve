import type { TwilioAccountSid } from "#channels/twilio/api.js";
import type { TwilioAuthToken } from "#channels/twilio/verify.js";

/** Credentials for the Twilio channel and its API. */
export interface TwilioChannelCredentials {
  readonly accountSid?: TwilioAccountSid;
  readonly authToken?: TwilioAuthToken;
}
