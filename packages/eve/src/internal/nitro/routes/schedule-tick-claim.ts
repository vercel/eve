import { Cron } from "croner";
import { createLogger, logError } from "#context/logging.js";
import { registerWorkflowWorldShutdownTask } from "#hosts/workflow-world-lifecycle.js";
import { toErrorMessage } from "#shared/errors.js";

const log = createLogger("schedule.claim");

const CLAIM_POOL_SIZE = 2;
const CLAIM_CONNECT_TIMEOUT_MS = 10_000;
const INSUFFICIENT_PRIVILEGE = "42501";
const DEFAULT_JOB_PREFIX = "workflow_";
const DEFAULT_CONNECTION_STRING = "postgres://world:world@localhost:5432/world";
const CLAIMS_TABLE = "eve.schedule_ticks";

const ENSURE_CLAIMS_TABLE_SQL = `DO $$
BEGIN
  IF to_regclass('${CLAIMS_TABLE}') IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('${CLAIMS_TABLE}'));
    CREATE SCHEMA IF NOT EXISTS eve;
    CREATE TABLE IF NOT EXISTS ${CLAIMS_TABLE} (
      job_prefix text NOT NULL,
      agent text NOT NULL,
      schedule text NOT NULL,
      tick timestamptz NOT NULL,
      claimed_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (job_prefix, agent, schedule, tick)
    );
  END IF;
END
$$`;

const CLAIM_TICK_SQL = `WITH claimed AS (
  INSERT INTO ${CLAIMS_TABLE} (job_prefix, agent, schedule, tick)
  VALUES ($1::text, $2::text, $3::text, $4::timestamptz)
  ON CONFLICT DO NOTHING
  RETURNING tick
), pruned AS (
  DELETE FROM ${CLAIMS_TABLE}
  WHERE job_prefix = $1::text AND agent = $2::text AND schedule = $3::text
    AND tick < $4::timestamptz - interval '1 day'
    AND EXISTS (SELECT 1 FROM claimed)
)
SELECT count(*)::int AS claimed FROM claimed`;

interface ClaimPool {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: readonly unknown[] }>;
  on(event: "error", listener: (error: Error) => void): unknown;
  end(): Promise<void>;
}

export type ClaimPoolConstructor = new (config: {
  allowExitOnIdle: boolean;
  connectionString: string;
  connectionTimeoutMillis: number;
  max: number;
}) => ClaimPool;

export interface ScheduleTickClaimData {
  readonly agent: string;
  readonly cron: string;
  readonly schedule: string;
  readonly timezone?: string;
}

export interface ScheduleTickClaim extends ScheduleTickClaimData {
  readonly firedAt: number;
  readonly Pool: ClaimPoolConstructor;
}

interface ClaimStore {
  readonly pool: ClaimPool;
  ready?: Promise<void>;
}

const storesByPool = new WeakMap<ClaimPoolConstructor, ClaimStore>();
let warnedUnclaimed = false;

export function nominalScheduleTick(
  cron: string,
  timezone: string | undefined,
  firedAt: number,
): Date {
  const [tick] = new Cron(cron, timezone === undefined ? {} : { timezone }).previousRuns(
    1,
    new Date(firedAt + 1),
  );
  if (tick === undefined) {
    throw new Error(
      `Schedule cron "${cron}" has no tick at or before ${new Date(firedAt).toISOString()}.`,
    );
  }
  return tick;
}

export async function claimScheduleTick(
  claim: ScheduleTickClaim,
): Promise<{ readonly claimed: boolean; readonly tick: Date }> {
  const tick = nominalScheduleTick(claim.cron, claim.timezone, claim.firedAt);
  const store = claimStore(claim.Pool);
  try {
    store.ready ??= store.pool.query(ENSURE_CLAIMS_TABLE_SQL).then(
      () => undefined,
      (error: unknown) => {
        store.ready = undefined;
        throw error;
      },
    );
    await store.ready;
    const { rows } = await store.pool.query(CLAIM_TICK_SQL, [
      process.env.WORKFLOW_POSTGRES_JOB_PREFIX || DEFAULT_JOB_PREFIX,
      claim.agent,
      claim.schedule,
      tick.toISOString(),
    ]);
    return { claimed: (rows[0] as { claimed?: number } | undefined)?.claimed === 1, tick };
  } catch (error) {
    if ((error as { code?: unknown } | undefined)?.code === INSUFFICIENT_PRIVILEGE) {
      if (!warnedUnclaimed) {
        warnedUnclaimed = true;
        log.warn(
          `Every process that runs schedules fires every tick, because the database role can't use ${CLAIMS_TABLE}. Let it create the "eve" schema once, then insert, select, and delete rows in ${CLAIMS_TABLE}, or run schedules in one process.`,
          { error: toErrorMessage(error) },
        );
      }
      return { claimed: true, tick };
    }
    throw new Error(
      `Couldn't claim the ${tick.toISOString()} tick of schedule "${claim.schedule}" in ${CLAIMS_TABLE}, so this process skipped it: ${toErrorMessage(error)}.`,
      { cause: error },
    );
  }
}

function claimStore(Pool: ClaimPoolConstructor): ClaimStore {
  let store = storesByPool.get(Pool);
  if (store !== undefined) return store;
  const pool = new Pool({
    allowExitOnIdle: true,
    connectionString:
      process.env.WORKFLOW_POSTGRES_URL || process.env.DATABASE_URL || DEFAULT_CONNECTION_STRING,
    connectionTimeoutMillis: CLAIM_CONNECT_TIMEOUT_MS,
    max: CLAIM_POOL_SIZE,
  });
  pool.on("error", (error) => logError(log, "schedule claim connection failed", error));
  registerWorkflowWorldShutdownTask(() => pool.end());
  store = { pool };
  storesByPool.set(Pool, store);
  return store;
}
