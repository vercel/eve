type Env = Record<string, string | undefined>;

export type Project = { team: string; name: string } | null;

/** The project a Vercel OIDC token names: its team's slug and its own name, or null when it doesn't read as one. */
export function projectOf(jwt: string): Project {
  try {
    const { owner, project } = JSON.parse(
      Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString(),
    );
    return typeof owner === "string" && typeof project === "string"
      ? { team: owner, name: project }
      : null;
  } catch {
    return null;
  }
}

/** Where a project's environment variables are kept in Vercel's dashboard: null when the project isn't known. */
export const envVarsPage = (project: Project): string | null =>
  project
    ? `https://vercel.com/${project.team}/${project.name}/settings/environment-variables`
    : null;

/**
 * This factory's name on its team: its Vercel project's. What a team keeps one of per name is named
 * for it (the Connect connectors, the Slack channel), so a team's second factory gets its own.
 * Vercel sets the name on a deployment; a dev server reads it from the token `vercel env pull` wrote.
 */
export function projectName(env: Env = process.env): string {
  return env.VERCEL_PROJECT_NAME || projectOf(env.VERCEL_OIDC_TOKEN ?? "")?.name || "factory";
}

/**
 * This factory's channels on its team's board, all under one named for the project: `project-factory`
 * for what's about no one repo, and with a `name`, `project-factory/rsi` for the factory itself or
 * `project-factory/web` for a repo. A team's second factory has its own, so neither hears the other.
 * A channel takes lowercase letters, digits, `-` and `_`, and 80 characters with what's under it:
 * a `.` in the project's name is a `-`, and a long name is cut to leave a repo's room.
 */
export function channel(name?: string, env: Env = process.env): string {
  const home = `project-${projectName(env)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")}`.slice(0, 48);
  return name ? `${home}/${name}` : home;
}

/**
 * A Slack channel named for the project, with `suffix` after its name. Slack takes less than Vercel
 * does: lowercase letters, digits, `-` and `_`, 80 characters at most. So a `.` becomes a `-`, and a
 * long name is cut to fit.
 */
export function slackChannel(suffix: string, env: Env = process.env): string {
  const name = projectName(env)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-");
  return `#${name.slice(0, 80 - suffix.length)}${suffix}`;
}

/**
 * The board this factory is on, by its name on the team: null is the team's default board.
 * Production is on the default one. Anything else, your dev server included, is on one of its own,
 * so it never answers production's threads. `BOARD_NAME` names another of the team's boards, for
 * either. The home puts the name into commands to copy, so one that starts with a `-`, or holds
 * what a shell reads inside double quotes (`"`, `$`, a backtick, `\`, `%`, `!`), is refused here.
 */
export function boardNamed(env: Env = process.env): string | null {
  const named = env.BOARD_NAME;
  if (named && (named.startsWith("-") || /["$`\\%!\p{Cc}]/u.test(named)))
    throw new Error(
      "BOARD_NAME names a board the factory can't put in a command: one that starts with - or holds any of \" $ ` \\ % !",
    );
  return named || (env.VERCEL_ENV === "production" ? null : "factory-dev");
}

/**
 * ` --name <board>` for a command to copy, or nothing for the team's default board: one plain word
 * as it is, and anything else in double quotes, which every shell reads alike for what
 * `boardNamed` lets through.
 */
export const nameFlag = (board: string | null): string =>
  board === null ? "" : ` --name ${/^[A-Za-z0-9._-]+$/.test(board) ? board : `"${board}"`}`;
