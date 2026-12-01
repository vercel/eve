import type { PhoneLinkRecord } from "../../lib/types/phone-link.js";
import { internalGet } from "./internal-api.js";

export async function fetchPhoneLinkForNumber(phoneNumber: string) {
  const body = await internalGet<{ link: PhoneLinkRecord | null }>(
    `/api/internal/phone/link?phoneNumber=${encodeURIComponent(phoneNumber)}`,
  );

  return body?.link ?? undefined;
}
