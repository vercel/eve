export class Cron {
  constructor(pattern: string, options?: { timezone?: string });
  constructor(
    pattern: string,
    options: { timezone: string; unref?: boolean },
    callback: () => void | Promise<void>,
  );
  previousRuns(n: number, reference?: Date): Date[];
  stop(): void;
}
