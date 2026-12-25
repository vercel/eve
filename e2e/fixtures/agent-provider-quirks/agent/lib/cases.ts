export const CROSS_PROVIDER_CASE = "[case: cross-provider]";
export const LENGTH_CONTINUATION_CASE = "[case: length-continuation]";
export const ERROR_CANCEL_CASE = "[case: error-cancel]";
export const MEDIA_COMPACTION_CASE = "[case: media-compaction]";

export const RELAY_TURN_2_MARKER = "[relay-turn: 2]";
export const RELAY_TURN_3_MARKER = "[relay-turn: 3]";

export const CROSS_LAB_CODE = "CROSS-LAB-9042";
export const MEDIA_CANARY_CODE = "MEDIA-CANARY-6184";
export const MEDIA_PDF_CODE = "MEDIA-PDF-3917";
export const APPENDIX_CANARY_CODE = "APPENDIX-CANARY-5529";

export const MEDIA_COMPACTION_THRESHOLD_TOKENS = 18_000;
export const MEDIA_COMPACTION_KEEP_RECENT_TOKENS = 4_000;

export function crossProviderSequence(startModel: string): readonly [string, string, string] {
  if (startModel.startsWith("google/")) {
    return [startModel, "anthropic/claude-opus-5.5", "openai/gpt-6.1-sol"];
  }
  if (startModel.startsWith("anthropic/")) {
    return [startModel, "google/gemini-helium", "openai/gpt-6.1-sol"];
  }
  return [startModel, "google/gemini-helium", "anthropic/claude-opus-5.5"];
}
