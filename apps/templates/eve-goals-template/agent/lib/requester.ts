/** The Slack thread a goal was started from, where its updates go. */
export interface Requester {
  readonly teamId: string;
  readonly channelId: string;
  readonly threadTs: string;
}

const PATTERN = /^slack:(T[A-Z0-9]+)\/([CDG][A-Z0-9]+)\/(\d+\.\d+)$/;

export function formatRequester({ teamId, channelId, threadTs }: Requester): string {
  return `slack:${teamId}/${channelId}/${threadTs}`;
}

export function parseRequester(value: string): Requester | null {
  const match = PATTERN.exec(value.trim());
  if (!match) return null;
  const [, teamId, channelId, threadTs] = match;
  return teamId && channelId && threadTs ? { teamId, channelId, threadTs } : null;
}
