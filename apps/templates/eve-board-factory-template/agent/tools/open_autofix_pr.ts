import { defineDynamic, defineTool } from "eve/tools";
import { repoConfig } from "../../app/api/board/[[...path]]/channels.ts";
import { connectors, factory, repoChannels } from "../../app/api/board/[[...path]]/factory.ts";
import { agentBoard, publicIssueTurn, threadOf } from "../lib/board.ts";
import { inputSchema, openAutofixPr, reviewDiff } from "../lib/open-autofix-pr.ts";

const tool = defineTool({
  description:
    "Open one pull request for this public GitHub issue from your clean local commit on HEAD. The host verifies the diff against GitHub's default branch, runs an independent security review, and pushes a signed commit. Use a public technical title and body with no private context.",
  inputSchema,
  async execute(input, ctx) {
    const thread = threadOf(ctx.session);
    if (!thread) return "Refused: no board thread";
    if (!publicIssueTurn(ctx.session))
      return "Refused: open_autofix_pr is only available on public-issue turns";
    const sandbox = await ctx.getSandbox();
    const board = agentBoard(factory);
    const { getToken } = await import("@vercel/connect");
    const publicRepos = Object.entries(repoChannels)
      .filter(([, entry]) => repoConfig(entry).public === true)
      .map(([repo]) => repo);
    return openAutofixPr(input, {
      thread,
      readThread: (id) => board.thread(id),
      publicRepos,
      mintToken: (scope) =>
        getToken(connectors.github, { subject: { type: "app" }, authorizationDetails: scope }),
      request: fetch,
      run: async (command) => sandbox.run({ command }),
      review: (change) => reviewDiff(change),
    });
  },
});

export default defineDynamic((ctx) =>
  publicIssueTurn(ctx.session) ? { open_autofix_pr: tool } : null,
);
