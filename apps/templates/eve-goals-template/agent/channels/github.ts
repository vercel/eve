import { connectGitHubCredentials } from "@vercel/connect/eve";
import { githubChannel } from "eve/channels/github";
import { describeGitHubEvent } from "eve/experimental/channels/github";
import { GITHUB_CONNECTOR, GITHUB_ORG } from "../lib/config.ts";

// GitHub is a source of events here, not a place to talk: goal threads
// subscribe to the events they wait on, such as a new issue or a finished check
// suite, and each one arrives as the thread's next turn. Enable the matching
// webhook events in the GitHub App's settings.
export default githubChannel({
  botName: "goals",
  credentials: connectGitHubCredentials(GITHUB_CONNECTOR),
  onComment: () => null,
  experimental: {
    subscriptions: {
      events: [
        "issues.opened",
        "check_suite.completed",
        "pull_request.closed",
        "pull_request_review.submitted",
      ],
      onSubscribe: ({ auth, subscription }) => {
        const owner = String(subscription.input.owner).toLowerCase();
        if (auth === null) throw new Error("Only a signed-in caller can watch GitHub.");
        if (GITHUB_ORG !== undefined && owner !== GITHUB_ORG) {
          throw new Error(`This agent only watches repositories owned by ${GITHUB_ORG}.`);
        }
      },
      onEvent: ({ event }) => describeGitHubEvent(event),
    },
  },
});
