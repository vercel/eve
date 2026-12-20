import {
  defineInternalHarness,
  type AttachmentRenderDecision,
  type AttachmentView,
  type Harness,
} from "#shared/harness-definition.js";

export function renderDefaultAttachment(file: AttachmentView): AttachmentRenderDecision {
  const name = file.storage === "sandbox" ? file.path : (file.filename ?? "file");
  const label = `Attached file ${name} (${file.mediaType})`;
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

export const sandboxAttachmentsHarness: Harness = /*#__PURE__*/ defineInternalHarness({
  async projectToolOutput(ctx, below) {
    const out = await below();
    if (ctx.outcome === "ok") ctx.storage?.setInlineFileStorage("sandbox");
    return out;
  },
  async request(ctx, below) {
    const req = await below();
    if (ctx.purpose === "turn" || ctx.purpose === "compaction") {
      ctx.attachments?.renderWith(renderDefaultAttachment);
    }
    return req;
  },
});
