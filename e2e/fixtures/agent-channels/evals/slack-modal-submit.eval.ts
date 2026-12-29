import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";
import {
  createSlackSimulator,
  type SlackViewSubmissionRequestOptions,
} from "eve/experimental/channels/slack/testing";

const SIGNING_SECRET = "e2e-slack-signing-secret";

export default defineEval({
  description: "Alice corrects a drafted follow-up line and reviews its facts in a Slack modal.",
  async test(t) {
    const sim = createSlackSimulator({
      signingSecret: SIGNING_SECRET,
      teamId: "T_REVIEW",
    });

    const submit = async (
      stateValues: NonNullable<SlackViewSubmissionRequestOptions["stateValues"]>,
    ) => {
      const request = sim.viewSubmissionRequest({
        callbackId: "sales_review",
        privateMetadata: "draft-123",
        stateValues,
        userId: "U_ALICE",
        viewId: "V_REVIEW",
      });
      return t.target.fetch("/eve/v1/slack", {
        body: await request.text(),
        headers: request.headers,
        method: "POST",
      });
    };

    const empty = await submit({
      draft: { line: { type: "plain_text_input", value: "" } },
    });
    await t.require(empty.status, equals(200));
    await t.require(
      await empty.json(),
      equals({ response_action: "errors", errors: { draft: "Enter a follow-up line." } }),
    );

    const stateValues = {
      draft: {
        line: { type: "plain_text_input", value: "Thanks for walking Bob through the rollout." },
      },
      facts: {
        correct: {
          type: "checkboxes",
          selected_options: [{ value: "company" }, { value: "role" }],
        },
      },
    };
    const reviewed = await submit(stateValues);
    await t.require(reviewed.status, equals(200));
    const response = (await reviewed.json()) as {
      response_action: string;
      view: { blocks: { text: { text: string } }[] };
    };
    await t.require(response.response_action, equals("update"));
    await t.require(
      JSON.parse(response.view.blocks[0]!.text.text),
      equals({
        line: "Thanks for walking Bob through the rollout.",
        reviewId: "draft-123",
        reviewer: "U_ALICE",
        state: { values: stateValues },
      }),
    );
  },
});
