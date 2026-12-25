import { crc32, deflateSync } from "node:zlib";

import { APPENDIX_CANARY_CODE, MEDIA_CANARY_CODE, MEDIA_PDF_CODE } from "./cases";

const WIDTH = 768;
const HEIGHT = 512;
const BANNER_HEIGHT = 96;
const WHITE = [255, 255, 255] as const;
const BLUE = [0, 0, 255] as const;
const ORANGE = [255, 140, 0] as const;

function pixel(x: number, y: number): readonly [number, number, number] {
  if (y < BANNER_HEIGHT) return BLUE;
  const cellX = x % (WIDTH / 4);
  const cellY = (y - BANNER_HEIGHT) % ((HEIGHT - BANNER_HEIGHT) / 2);
  return cellX >= 48 && cellX < 144 && cellY >= 64 && cellY < 144 ? ORANGE : WHITE;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeBuffer = Buffer.from(type, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])) >>> 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

export function renderEvidencePngBase64(): string {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(WIDTH, 0);
  ihdr.writeUInt32BE(HEIGHT, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows = Array.from({ length: HEIGHT }, (_, y) => {
    const row = Buffer.alloc(1 + WIDTH * 3);
    for (let x = 0; x < WIDTH; x += 1) row.set(pixel(x, y), 1 + x * 3);
    return row;
  });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(Buffer.concat(rows), { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

export function renderEvidencePdfBase64(): string {
  const line = `Release Evidence Schedule. Confirmed PDF Code: ${MEDIA_PDF_CODE}.`;
  const escaped = line.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
  const stream = `BT\n/F1 14 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}endstream\nendobj\n`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8").toString("base64");
}

const SERVICES = [
  "catalog-index",
  "checkout-ledger",
  "shipping-quotes",
  "invoice-archive",
  "inventory-sync",
  "notification-relay",
  "warehouse-dispatch",
  "returns-intake",
  "tax-settlement",
  "pricing-rules",
] as const;

const REGIONS = [
  "Oregon",
  "Virginia",
  "Dublin",
  "Frankfurt",
  "Tokyo",
  "Singapore",
  "Sydney",
  "Montreal",
] as const;

const REVIEWERS = ["Alice", "Bob", "Clara", "David", "Elena", "Farid", "Grace", "Hector"] as const;

const NOTES = [
  "verified retry backoff behavior under transient upstream timeouts and confirmed queue depth stayed flat",
  "checked schema compatibility for backward readers during rolling deployment across regional clusters",
  "reviewed cold-start latency percentiles after dependency refresh and confirmed steady tail response times",
  "validated idempotency key deduplication across duplicate webhook deliveries and operator replays",
  "inspected structured log redaction rules to confirm customer addresses and payment fields remain masked",
  "measured database connection pool saturation under synthetic burst load with zero dropped transactions",
  "audited graceful shutdown drains so in-flight requests finish before container termination signals fire",
  "confirmed alert routing thresholds and runbook links match the current on-call rotation schedule",
] as const;

export function buildEvidenceProse(section: "media" | "appendix"): string {
  const code = section === "media" ? MEDIA_CANARY_CODE : APPENDIX_CANARY_CODE;
  const heading = section === "media" ? "Visual Evidence Notes" : "Release Audit Appendix";
  const offset = section === "media" ? 0 : 5;
  const month = section === "media" ? "May" : "November";

  const lines = [
    `# ${heading}`,
    `Evidence Code: ${code}`,
    "Prepared for Alice and Bob's release readiness review.",
    "",
  ];
  const entryCount = section === "media" ? 200 : 300;
  for (let index = 0; index < entryCount; index += 1) {
    const service = SERVICES[(index + offset) % SERVICES.length]!;
    const region = REGIONS[(index * 3 + offset) % REGIONS.length]!;
    const reviewer = REVIEWERS[(index * 5 + offset) % REVIEWERS.length]!;
    const note = NOTES[(index * 7 + offset) % NOTES.length]!;
    const day = (index % 28) + 1;
    lines.push(
      `Entry ${index + 1} (${month} ${day}, ${region}): ${reviewer} reviewed ${service} and ${note}. No blocking defects were observed.`,
    );
  }
  lines.push("");
  lines.push(`End of ${heading}. Confirmed Evidence Code: ${code}`);
  return lines.join("\n");
}
