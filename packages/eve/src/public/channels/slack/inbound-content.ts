import { formatSlackLink } from "#compiled/@chat-adapter/slack/format.js";
import { asNonEmptyString, asString } from "#public/channels/shared/json.js";
import { isObject } from "#shared/guards.js";

export function resolveSlackInboundMrkdwn(text: string, raw: Record<string, unknown>): string {
  try {
    const extracted = [
      ...extractBlockKitLines(raw.blocks),
      ...extractLegacyAttachmentLines(raw.attachments),
    ]
      .join("\n")
      .trim();
    const trimmed = text.trim();
    if (!trimmed) return extracted;
    if (!extracted) return text;
    const normText = normalizeComparable(trimmed);
    const normExtracted = normalizeComparable(extracted);
    if (normExtracted === normText) return text;
    const attachmentText = extractLegacyAttachmentLines(raw.attachments).join("\n").trim();
    if (attachmentText) {
      const blockText = extractBlockKitLines(raw.blocks).join("\n").trim();
      return [
        text,
        ...(blockText && !normText.includes(normalizeComparable(blockText)) ? [blockText] : []),
        ...(!normText.includes(normalizeComparable(attachmentText)) ? [attachmentText] : []),
      ].join("\n");
    }
    if (
      (extracted.length > trimmed.length && normExtracted.includes(normText)) ||
      extracted.length >= trimmed.length * 2
    ) {
      return extracted;
    }
    return text;
  } catch {
    return text;
  }
}

export function readSlackTextObject(textObject: unknown): string {
  return isObject(textObject) && typeof textObject.text === "string" ? textObject.text : "";
}

function pushText(lines: string[], value: unknown): void {
  const t = readSlackTextObject(value);
  if (t) lines.push(t);
}

function pushActions(lines: string[], elements: unknown): void {
  if (!Array.isArray(elements)) return;
  const labels = elements
    .map((e) => (isObject(e) ? readSlackTextObject(e.text) : ""))
    .filter(Boolean);
  if (labels.length > 0) lines.push(labels.map((l) => `[${l}]`).join(" "));
}

function pushCard(lines: string[], card: Record<string, unknown>): void {
  pushText(lines, card.title);
  pushText(lines, card.subtitle);
  pushText(lines, card.body);
  pushText(lines, card.subtext);
  pushActions(lines, card.actions);
}

function extractBlockKitLines(blocks: unknown): string[] {
  if (!Array.isArray(blocks)) return [];
  const lines: string[] = [];
  for (const block of blocks) {
    if (!isObject(block)) continue;
    switch (block.type) {
      case "section":
        pushText(lines, block.text);
        if (Array.isArray(block.fields)) block.fields.forEach((f) => pushText(lines, f));
        if (isObject(block.accessory) && block.accessory.type === "button")
          pushActions(lines, [block.accessory]);
        break;
      case "header":
        pushText(lines, block.text);
        break;
      case "video":
        pushText(lines, block.title);
        pushText(lines, block.description);
        break;
      case "markdown":
        if (asNonEmptyString(block.text)) lines.push(block.text as string);
        break;
      case "table":
      case "data_table":
        pushText(lines, block.caption);
        if (Array.isArray(block.rows)) {
          for (const row of block.rows) {
            if (!Array.isArray(row)) continue;
            const cells = row.map((cell) => {
              if (!isObject(cell)) return "";
              if (cell.type === "rich_text") return richTextPartsToPlain(cell.elements);
              if (typeof cell.text === "string") return cell.text;
              return typeof cell.value === "number" || typeof cell.value === "string"
                ? String(cell.value)
                : "";
            });
            if (cells.some(Boolean)) lines.push(cells.join(" | "));
          }
        }
        break;
      case "card":
        pushCard(lines, block);
        break;
      case "carousel":
        if (Array.isArray(block.elements))
          block.elements.forEach((c) => isObject(c) && pushCard(lines, c));
        break;
      case "container":
        pushText(lines, block.title);
        pushText(lines, block.subtitle);
        lines.push(...extractBlockKitLines(block.child_blocks));
        break;
      case "context":
        if (Array.isArray(block.elements)) {
          for (const el of block.elements) {
            if (!isObject(el)) continue;
            if (el.type === "image") {
              if (asNonEmptyString(el.alt_text)) lines.push(el.alt_text as string);
            } else {
              pushText(lines, el);
            }
          }
        }
        break;
      case "actions":
        pushActions(lines, block.elements);
        break;
      case "rich_text": {
        const t = richTextPartsToPlain(block.elements);
        if (t) lines.push(t);
        break;
      }
      case "image":
        if (asNonEmptyString(block.alt_text)) lines.push(block.alt_text as string);
        if (isObject(block.title)) pushText(lines, block.title);
        break;
    }
  }
  return lines;
}

function extractLegacyAttachmentLines(legacyAttachments: unknown): string[] {
  if (!Array.isArray(legacyAttachments)) return [];
  const lines: string[] = [];
  for (const att of legacyAttachments) {
    if (!isObject(att)) continue;
    const start = lines.length;
    for (const key of ["pretext", "title", "text"] as const) {
      if (asNonEmptyString(att[key])) lines.push(att[key] as string);
    }
    if (Array.isArray(att.fields)) {
      for (const f of att.fields) {
        if (!isObject(f)) continue;
        const title = asString(f.title)?.trim() ?? "";
        const value = asString(f.value)?.trim() ?? "";
        if (title && value) lines.push(`${title}: ${value}`);
        else if (value || title) lines.push(value || title);
      }
    }
    if (asNonEmptyString(att.footer)) lines.push(att.footer as string);
    lines.push(...extractBlockKitLines(att.blocks));
    if (Array.isArray(att.message_blocks)) {
      for (const mb of att.message_blocks) {
        if (!isObject(mb) || !isObject(mb.message)) continue;
        const bLines = extractBlockKitLines(mb.message.blocks);
        if (bLines.length > 0) lines.push(...bLines);
        else if (asNonEmptyString(mb.message.text)) lines.push(mb.message.text as string);
      }
    }
    if (lines.length === start && asNonEmptyString(att.fallback))
      lines.push(att.fallback as string);
  }
  return lines;
}

function richTextPartsToPlain(elements: unknown): string {
  if (!Array.isArray(elements)) return "";
  return elements
    .map((el) => {
      if (!isObject(el)) return "";
      if (el.type === "rich_text_list") {
        return Array.isArray(el.elements)
          ? el.elements
              .map((item) => (isObject(item) ? richTextInlineToPlain(item.elements) : ""))
              .filter(Boolean)
              .join("\n")
          : "";
      }
      if (
        el.type === "rich_text_section" ||
        el.type === "rich_text_preformatted" ||
        el.type === "rich_text_quote"
      ) {
        return richTextInlineToPlain(el.elements);
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function richTextInlineToPlain(elements: unknown): string {
  if (!Array.isArray(elements)) return "";
  const parts: string[] = [];
  for (const el of elements) {
    if (!isObject(el)) continue;
    switch (el.type) {
      case "text":
        if (typeof el.text === "string") parts.push(el.text);
        break;
      case "link":
        if (typeof el.url === "string" && typeof el.text === "string") {
          try {
            parts.push(formatSlackLink(el.url, el.text));
          } catch (error) {
            if (error instanceof TypeError) parts.push(`${el.text} (${el.url})`);
            else throw error;
          }
        } else if (typeof el.text === "string") parts.push(el.text);
        else if (typeof el.url === "string") parts.push(el.url);
        break;
      case "emoji":
        if (typeof el.name === "string") parts.push(`:${el.name}:`);
        break;
      case "user":
        if (typeof el.user_id === "string") parts.push(`<@${el.user_id}>`);
        break;
      case "channel":
        if (typeof el.channel_id === "string") parts.push(`<#${el.channel_id}>`);
        break;
      case "usergroup":
        if (typeof el.usergroup_id === "string") parts.push(`<!subteam^${el.usergroup_id}>`);
        break;
      case "broadcast":
        if (typeof el.range === "string") parts.push(`<!${el.range}>`);
        break;
      case "date":
        if (typeof el.fallback === "string") parts.push(el.fallback);
        break;
    }
  }
  return parts.join("");
}

function normalizeComparable(input: string): string {
  return input
    .replace(/<(https?:\/\/[^|>]+)>/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
}
