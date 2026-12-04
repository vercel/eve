import type { ModelMessage, UserContent } from "ai";

import type { HarnessModelMessage } from "#harness/messages.js";

export interface HydrateAttachmentsOptions {
  readonly filesOutsideToolResults?: boolean;
}

export interface AttachmentPort {
  stageIncoming(message: string | UserContent): Promise<string | UserContent>;
  stageHistory(messages: readonly HarnessModelMessage[]): Promise<HarnessModelMessage[]>;
  stageToolMedia(messages: readonly ModelMessage[]): Promise<ModelMessage[]>;
  hydrateForModel(
    messages: readonly ModelMessage[],
    options?: HydrateAttachmentsOptions,
  ): Promise<ModelMessage[]>;
}

export const NOOP_ATTACHMENT_PORT: AttachmentPort = {
  async stageIncoming(message) {
    return message;
  },
  async stageHistory(messages) {
    return [...messages];
  },
  async stageToolMedia(messages) {
    return [...messages];
  },
  async hydrateForModel(messages) {
    return [...messages];
  },
};
