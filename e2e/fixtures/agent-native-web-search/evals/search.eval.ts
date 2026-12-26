import { defineEval } from "eve/evals";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Anthropic web search returns result pages and OpenAI web search returns the action it took.
 * Google native search grounding runs inline inside GenerateContent without emitting a tool-call
 * event, reporting `webSearchQueries` and `groundingChunks` in `model.settled` providerMetadata.
 */
function isNativeSearchOutput(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(
      (result) =>
        isRecord(result) && result.type === "web_search_result" && typeof result.url === "string",
    );
  }
  return isRecord(value) && isRecord(value.action) && typeof value.action.type === "string";
}

function hasGoogleSearchGrounding(providerMetadata: unknown): boolean {
  if (!isRecord(providerMetadata)) return false;
  const googleMeta = isRecord(providerMetadata.googleVertex)
    ? providerMetadata.googleVertex
    : isRecord(providerMetadata.google)
      ? providerMetadata.google
      : undefined;
  if (!googleMeta || !isRecord(googleMeta.groundingMetadata)) return false;
  const { webSearchQueries, groundingChunks } = googleMeta.groundingMetadata;
  return (
    Array.isArray(webSearchQueries) &&
    webSearchQueries.some((query) => typeof query === "string" && query.length > 0) &&
    Array.isArray(groundingChunks) &&
    groundingChunks.length > 0
  );
}

export default defineEval({
  tags: ["real-model"],
  description: "Native Gateway search runs the model vendor's hosted search and cites a source.",
  async test(t) {
    const turn = await t.send(
      [
        "Alice is learning how to map array elements and flatten the results by one level.",
        "Use web_search to find MDN's English reference for Array.prototype.flatMap.",
        "Reply with the reference's title and its URL so she can read it.",
      ].join("\n"),
    );

    turn.expectOk();
    if (process.env.EVE_E2E_MODEL?.startsWith("google/") === true) {
      turn.eventsSatisfy("web_search runs the model vendor's hosted search", (events) =>
        events.some(
          (event) =>
            event.type === "model.settled" && hasGoogleSearchGrounding(event.data.providerMetadata),
        ),
      );
    } else {
      turn
        .calledTool("web_search", { output: isNativeSearchOutput })
        .label("web_search runs the model vendor's hosted search");
    }
    turn.noFailedCalls();
    t.messageIncludes(/developer\.mozilla\.org\/[^\s]*flatMap/iu);
  },
});
