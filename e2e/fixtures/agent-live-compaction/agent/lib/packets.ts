export const CALIBRATION_CASE = "[case: calibration]";
export const LIVE_COMPACTION_CASE = "[case: live-compaction]";

export const PACKET_ALPHA_CODE = "AUDIT-ALPHA-7391";
export const PACKET_BETA_CODE = "AUDIT-BETA-4826";

export const LIVE_COMPACTION_THRESHOLD_TOKENS = 20_000;
export const LIVE_COMPACTION_KEEP_RECENT_TOKENS = 4_000;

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
  "customer-profiles",
  "gift-cards",
  "subscription-billing",
  "fraud-screening",
  "storefront-search",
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
  "London",
  "Stockholm",
] as const;

const REVIEWERS = [
  "Alice",
  "Bob",
  "Clara",
  "David",
  "Elena",
  "Farid",
  "Grace",
  "Hector",
  "Iris",
  "Jonas",
] as const;

const CHECKS = [
  "verified retry backoff behavior under transient upstream timeouts and confirmed queue depth stayed flat",
  "checked schema compatibility for backward readers during rolling deployment across every regional cluster",
  "reviewed cold-start latency percentiles after dependency refresh and confirmed steady tail response times",
  "validated idempotency key deduplication across duplicate webhook deliveries and manual operator replays",
  "inspected structured log redaction rules to confirm customer addresses and payment fields remain masked",
  "measured database connection pool saturation under synthetic burst load with zero dropped transactions",
  "audited graceful shutdown drains so in-flight requests finish before container termination signals fire",
  "confirmed alert routing thresholds and runbook links match the current on-call rotation schedule",
  "replayed yesterday's staging traffic sample through the release candidate with identical output checksums",
  "checked disk usage growth and temporary file cleanup across long-running background worker pools",
] as const;

/**
 * Builds a deterministic ~48 KB (~12,000-token) plain-English audit packet.
 * Varied prose keeps BPE token counts aligned with byte-based estimation and
 * stays well under the default 100 KB tool-output budget so the full text
 * enters model history verbatim.
 */
export function buildAuditPacket(section: "alpha" | "beta"): string {
  const code = section === "alpha" ? PACKET_ALPHA_CODE : PACKET_BETA_CODE;
  const label = section === "alpha" ? "Section Alpha" : "Section Beta";
  const quarter = section === "alpha" ? "first-half" : "second-half";
  const offset = section === "alpha" ? 0 : 7;

  const lines: string[] = [
    `# Release Audit Packet — ${label}`,
    `Packet Code: ${code}`,
    `Scope: ${quarter} service readiness verification prepared for Alice and Bob.`,
    "",
  ];

  // 220 varied prose entries ≈ 48 KB (~12,000 tokens).
  for (let index = 0; index < 220; index += 1) {
    const service = SERVICES[(index + offset) % SERVICES.length]!;
    const region = REGIONS[(index * 3 + offset) % REGIONS.length]!;
    const reviewer = REVIEWERS[(index * 5 + offset) % REVIEWERS.length]!;
    const check = CHECKS[(index * 7 + offset) % CHECKS.length]!;
    const day = (index % 28) + 1;
    const month = section === "alpha" ? "April" : "October";
    lines.push(
      `Entry ${index + 1} (${month} ${day}, ${region}): ${reviewer} reviewed ${service} and ${check}. No blocking defects were observed, and the staging sign-off note was archived for the release handoff.`,
    );
  }

  lines.push("");
  lines.push(`End of ${label}. Confirmed Packet Code: ${code}`);
  return lines.join("\n");
}
