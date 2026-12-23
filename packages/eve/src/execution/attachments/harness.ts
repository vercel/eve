import { MAX_FORCED_INLINE_BYTES } from "#shared/attachments/sandbox-refs.js";
import {
  defineHarness,
  type AttachmentRenderDecision,
  type AttachmentView,
  type Harness,
  type HarnessModelSnapshot,
} from "#shared/harness-definition.js";

const GEMINI_MODEL_ID = /(?:^|\/)gemini(?:[.-]|$)/i;

function isGeminiModel(model: HarnessModelSnapshot | undefined): boolean {
  if (model === undefined) return false;
  const id = model.id.toLowerCase();
  if (GEMINI_MODEL_ID.test(id)) return true;
  const provider = model.provider?.toLowerCase() ?? "";
  return (
    (provider === "google" || provider.startsWith("google.generative-ai")) &&
    !id.includes("gemma") &&
    !id.includes("claude")
  );
}

function isGeminiInlineMedia(mediaType: string): boolean {
  return mediaType.startsWith("video/") || mediaType.startsWith("audio/");
}

function renderAttachmentForModel(
  file: AttachmentView,
  model: HarnessModelSnapshot | undefined,
): AttachmentRenderDecision {
  const name = file.storage === "sandbox" ? file.path : (file.filename ?? "file");
  const label = `Attached file ${name} (${file.mediaType})`;
  if (file.storage === "sandbox") {
    const force =
      !file.canInline &&
      isGeminiModel(model) &&
      isGeminiInlineMedia(file.mediaType) &&
      file.size <= MAX_FORCED_INLINE_BYTES;
    return file.canInline || force
      ? {
          fallback: `FileNotFound: Current snapshot may be newer and does not contain ${file.path}.`,
          ...(force && { force: true }),
          kind: "inline",
          label,
        }
      : { kind: "note", text: label };
  }
  return {
    fallback: `Attachment ${name} (${file.mediaType}) could not be loaded from storage.`,
    kind: "inline",
  };
}

export function renderDefaultAttachment(file: AttachmentView): AttachmentRenderDecision {
  return renderAttachmentForModel(file, undefined);
}

export const sandboxAttachmentsHarness: Harness = /*#__PURE__*/ defineHarness({
  async toolResult(ctx, below) {
    const out = await below();
    if (ctx.outcome === "ok") ctx.storage?.setInlineFileStorage("sandbox");
    return out;
  },
  async request(ctx, below) {
    const req = await below();
    if (ctx.purpose === "turn" || ctx.purpose === "compaction") {
      ctx.attachments?.renderWith((file) => renderAttachmentForModel(file, ctx.model));
    }
    return req;
  },
});
