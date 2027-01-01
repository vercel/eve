import {
  defineHarness,
  type AttachmentRenderDecision,
  type AttachmentView,
  type Harness,
  type HarnessModelSnapshot,
  type RenderAttachment,
} from "#shared/harness-definition.js";
import { GEMINI_MODEL_ID } from "#execution/model-port/prompt-cache.js";

const GEMINI_DEFAULT_INLINE_MEDIA_ENCODED_BUDGET = 12 * 1024 * 1024;

function base64EncodedBytes(rawBytes: number): number {
  return Math.ceil(rawBytes / 3) * 4;
}

function isOpenAiCompatibleModel(model: HarnessModelSnapshot | undefined): boolean {
  return model?.provider?.toLowerCase().includes("openai-compatible") ?? false;
}

function isGeminiModel(model: HarnessModelSnapshot | undefined): boolean {
  if (model === undefined || isOpenAiCompatibleModel(model)) return false;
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

function renderNonGeminiAttachment(
  file: AttachmentView,
  openAiCompatible: boolean,
): AttachmentRenderDecision {
  const name = file.storage === "sandbox" ? file.path : (file.filename ?? "file");
  const label = `Attached file ${name} (${file.mediaType})`;
  if (openAiCompatible && file.mediaType === "application/pdf") {
    return { kind: "note", text: label };
  }
  if (file.storage === "sandbox") {
    return file.canInline
      ? {
          fallback: `FileNotFound: Current snapshot may be newer and does not contain ${file.path}.`,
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

function createModelAttachmentRenderer(model: HarnessModelSnapshot | undefined): RenderAttachment {
  const openAiCompatible = isOpenAiCompatibleModel(model);
  const gemini = isGeminiModel(model);
  if (!gemini) {
    return (file) => renderNonGeminiAttachment(file, openAiCompatible);
  }
  let remainingGeminiEncodedBytes = GEMINI_DEFAULT_INLINE_MEDIA_ENCODED_BUDGET;
  let budgetQueue: Promise<void> = Promise.resolve();
  return async (file, read) => {
    if (file.storage !== "sandbox" || file.canInline || !isGeminiInlineMedia(file.mediaType)) {
      return renderNonGeminiAttachment(file, false);
    }
    const label = `Attached file ${file.path} (${file.mediaType})`;
    const fallback = `FileNotFound: Current snapshot may be newer and does not contain ${file.path}.`;
    const prev = budgetQueue;
    let release!: () => void;
    budgetQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      const encoded = base64EncodedBytes(file.size);
      if (encoded > remainingGeminiEncodedBytes) {
        return { kind: "note", text: label };
      }
      const bytes = await read();
      if (bytes === null) {
        return { kind: "note", text: fallback };
      }
      remainingGeminiEncodedBytes -= encoded;
      return {
        fallback,
        force: true,
        kind: "inline",
        label,
      };
    } finally {
      release();
    }
  };
}

export function renderDefaultAttachment(file: AttachmentView): AttachmentRenderDecision {
  return renderNonGeminiAttachment(file, false);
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
      ctx.attachments?.renderWith(createModelAttachmentRenderer(ctx.model));
    }
    return req;
  },
});
