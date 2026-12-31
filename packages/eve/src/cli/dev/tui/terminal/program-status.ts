const OSC_7501_PREFIX = "\x1b]7501;";
const ST = "\x1b\\";
const APP_ID = "eve";
const MAX_MSG_BYTES = 256;
const CLEAR_SEQUENCE = `${OSC_7501_PREFIX}state=clear${ST}`;

export type ProgramStatusState = "idle" | "working" | "done" | "blocked" | "error" | "clear";
export type ProgramStatusBlockedKind = "permission" | "question" | "auth";

export interface ProgramStatusReport {
  readonly state: ProgramStatusState;
  readonly kind?: ProgramStatusBlockedKind;
  readonly msg?: string;
}

export function supportsProgramStatus(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (env.TERM === "dumb") return false;
  const vte = env.VTE_VERSION;
  if (vte !== undefined && vte.length > 0) {
    const version = Number.parseInt(vte, 10);
    if (Number.isFinite(version) && version < 5400) return false;
  }
  return true;
}

export function formatProgramStatus(report: ProgramStatusReport): string {
  if (report.state === "clear") return CLEAR_SEQUENCE;
  const pairs = [`state=${report.state}`, `app=${APP_ID}`];
  if (report.state === "blocked" && report.kind !== undefined) {
    pairs.push(`kind=${report.kind}`);
  }
  if (report.msg !== undefined) {
    const encoded = encodeStatusMessage(report.msg);
    if (encoded !== undefined) pairs.push(`msg=${encoded}`);
  }
  return `${OSC_7501_PREFIX}${pairs.join(":")}${ST}`;
}

function encodeStatusMessage(raw: string): string | undefined {
  let cleaned = "";
  for (const ch of raw) {
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      cleaned += " ";
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) continue;
    cleaned += ch;
  }
  const normalized = cleaned.replace(/\s+/gu, " ").trim();
  if (normalized.length === 0) return undefined;
  const truncated = truncateUtf8(normalized, MAX_MSG_BYTES);
  return Buffer.from(truncated, "utf8").toString("base64");
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let out = "";
  for (const ch of text) {
    const width = Buffer.byteLength(ch, "utf8");
    if (bytes + width > maxBytes) break;
    out += ch;
    bytes += width;
  }
  return out;
}

export class ProgramStatusReporter {
  readonly #write: (chunk: string) => void;
  readonly #enabled: boolean;
  #lastSequence?: string;

  constructor(write: (chunk: string) => void, enabled: boolean) {
    this.#write = write;
    this.#enabled = enabled;
  }

  report(next: ProgramStatusReport): void {
    if (!this.#enabled) return;
    const sequence = formatProgramStatus(next);
    if (sequence === this.#lastSequence) return;
    this.#lastSequence = sequence;
    this.#write(sequence);
  }

  clear(): void {
    if (
      !this.#enabled ||
      this.#lastSequence === undefined ||
      this.#lastSequence === CLEAR_SEQUENCE
    ) {
      return;
    }
    this.#lastSequence = CLEAR_SEQUENCE;
    this.#write(CLEAR_SEQUENCE);
  }
}
