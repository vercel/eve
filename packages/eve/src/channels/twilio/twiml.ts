import {
  emptyTwilioResponse as emptyPrimitiveResponse,
  escapeXml as escapePrimitiveXml,
  gatherSpeechTwilioResponse as gatherSpeechPrimitiveResponse,
  sayTwilioResponse as sayPrimitiveResponse,
  twilioResponse,
} from "#compiled/@chat-adapter/twilio/voice.js";

/** Options for rendering a Twilio `<Gather input="speech">` TwiML response. */
export interface TwilioGatherTwimlOptions {
  actionOnEmptyResult?: boolean;
  actionUrl: string;
  hints?: readonly string[] | string;
  language?: string;
  method?: "GET" | "POST";
  profanityFilter?: boolean;
  prompt: string;
  speechModel?: string;
  speechTimeout?: "auto" | string;
  timeoutSeconds?: number;
  voice?: string;
}

export function emptyTwilioResponse(): Response {
  return emptyPrimitiveResponse();
}

export function escapeXml(value: string): string {
  return escapePrimitiveXml(value);
}

export function gatherSpeechTwilioResponse(options: TwilioGatherTwimlOptions): Response {
  return gatherSpeechPrimitiveResponse(options);
}

export function sayTwilioResponse(message: string): Response {
  return sayPrimitiveResponse(message);
}

export function twimlResponse(twiml: string): Response {
  return twilioResponse(twiml);
}
