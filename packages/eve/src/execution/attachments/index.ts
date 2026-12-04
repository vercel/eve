import type { AttachmentPort } from "#harness/ports.js";
import {
  hydrateSandboxAttachments,
  moveToolResultFilesToUserMessages,
  stageAttachmentsToSandbox,
  stageHistoryAttachments,
  stageToolResultMedia,
} from "#execution/attachments/staging.js";

export function createExecutionAttachmentPort(): AttachmentPort {
  return {
    stageIncoming: stageAttachmentsToSandbox,
    stageHistory: stageHistoryAttachments,
    stageToolMedia: stageToolResultMedia,
    async hydrateForModel(messages, options) {
      const hydrated = await hydrateSandboxAttachments(messages);
      return options?.filesOutsideToolResults
        ? moveToolResultFilesToUserMessages(hydrated)
        : hydrated;
    },
  };
}
