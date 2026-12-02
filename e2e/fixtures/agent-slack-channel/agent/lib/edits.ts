// The Slack channel's onMessageEdited hook and the check_thread tool run in
// the same local server process, so the tool can wait until the hook has seen
// an edit. That keeps the edit inside the running turn without a timing race.
const seen = new Set<string>();
const waiters = new Set<() => void>();

export function noteEdit(channelId: string, ts: string): void {
  seen.add(`${channelId}:${ts}`);
  for (const wake of waiters) wake();
  waiters.clear();
}

export async function waitForAnyEdit(timeoutMs: number): Promise<boolean> {
  if (seen.size > 0) return true;
  return await new Promise<boolean>((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      waiters.delete(wake);
      resolve(false);
    }, timeoutMs);
    waiters.add(wake);
  });
}
