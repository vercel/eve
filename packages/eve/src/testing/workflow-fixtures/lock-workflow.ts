import { lock } from "#hosts/workflow/runtime/lock.js";

export interface LockProbeResult {
  readonly key: string;
  readonly concurrency: number;
  readonly fencingToken: number;
  readonly leaseExpiresAt: Date;
  readonly released: boolean;
  readonly leaseExpired: boolean;
}

async function echoFencingTokenStep(token: number): Promise<number> {
  "use step";
  return token;
}

export async function lockWorkflow(key: string): Promise<LockProbeResult> {
  "use workflow";
  const slot = await lock(key, { concurrency: 1, lease: "5m" });
  try {
    const confirmedToken = await echoFencingTokenStep(slot.fencingToken);
    const release = await slot.release();
    return {
      key: slot.key,
      concurrency: slot.concurrency,
      fencingToken: confirmedToken,
      leaseExpiresAt: slot.leaseExpiresAt,
      released: release.released,
      leaseExpired: release.leaseExpired,
    };
  } finally {
    await slot.release();
  }
}

export async function lockUsingWorkflow(key: string): Promise<number> {
  "use workflow";
  await using slot = await lock(key, { concurrency: 1, lease: "5m" });
  return await echoFencingTokenStep(slot.fencingToken);
}
