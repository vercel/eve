import { stackOf, type HarnessLayer } from "#definitions/harness/stack.js";
import {
  defineInternalHarness,
  type AttachmentRenderDecision,
  type AttachmentView,
  type Harness,
} from "#shared/harness-definition.js";

function renderDefaultAttachment(file: AttachmentView): AttachmentRenderDecision {
  if (file.storage === "sandbox") {
    const label = `Attached file ${file.path} (${file.mediaType})`;
    return file.canInline
      ? {
          fallback: `FileNotFound: Current snapshot may be newer and does not contain ${file.path}.`,
          kind: "inline",
          label,
        }
      : { kind: "note", text: label };
  }
  const fallback = `Attachment ${file.filename ?? "file"} (${file.mediaType}) could not be loaded from storage.`;
  return { fallback, kind: "inline" };
}

export const sandboxAttachmentsHarness: Harness = /*#__PURE__*/ defineInternalHarness({
  async projectToolOutput(ctx, below) {
    const out = await below();
    ctx.storage?.setInlineFileStorage("sandbox");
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

export const sandboxAttachmentsLayer: HarnessLayer = /*#__PURE__*/ {
  ...stackOf([{ harness: sandboxAttachmentsHarness, label: "eve.attachments" }]).layers[0]!,
  id: "eve.attachments",
};
