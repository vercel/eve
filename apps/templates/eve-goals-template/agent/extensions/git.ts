import type { SessionAuthContext } from "eve/context";
import git from "eve/extensions/git";
import { GITHUB_CONNECTOR, GITHUB_ORG } from "../lib/config.ts";
import { brokerGitHubLease } from "../lib/github.ts";

// Slack users, and goal-thread turns started by a team member or by the
// agent's own check-ins. Synced users from outside the team, such as Slack
// Connect guests replying in a synced thread, can't run `git__gh`.
function canUseGitHub(auth: SessionAuthContext | null): boolean {
  if (auth?.authenticator === "slack-webhook") return auth.principalType === "user";
  if (auth?.authenticator !== "board-watcher") return false;
  const { actor_kind: actorKind, self_schedule: selfSchedule } = auth.attributes;
  return actorKind === "person" || selfSchedule === "true";
}

// GitHub App installation tokens, scoped to one repository per command.
// `authorize` is the only access check on `git__gh`.
export default git({
  github: {
    connector: GITHUB_CONNECTOR,
    broker: brokerGitHubLease,
    principalType: "app",
    authorize: ({ auth, owner }) =>
      canUseGitHub(auth) && (GITHUB_ORG === undefined || owner.toLowerCase() === GITHUB_ORG),
  },
});
