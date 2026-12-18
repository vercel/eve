import type { FrictionReport } from "./friction-types.js";
import type { Active, Experiment, Lease, Observation } from "./types.js";

export interface RecoveryWrite {
  key: string;
  expected: string | null;
  value: { revision: string; head: string; heads: string[]; seal: string; count: number };
}

export interface Storage {
  readonly scope: string;
  hasRecord(key: string): Promise<boolean>;
  get<T>(key: string): Promise<T | null>;
  put(key: string, value: unknown, days?: number): Promise<void>;
  markFriction(week: number, marks: readonly string[]): Promise<void>;
  frictionMarks(week: number, limit: number): Promise<string[]>;
  sealFriction(report: FrictionReport): Promise<FrictionReport>;
  observe(observation: Observation): Promise<void>;
  observeMany(observations: readonly Observation[]): Promise<void>;
  list<T>(prefix: string, limit?: number): Promise<T[]>;
  observations(
    from: number,
    to: number,
  ): Promise<{ values: Observation[]; complete: boolean; reasons?: string[] }>;
  acquire(owner: string, leaseMs?: number): Promise<Active | null>;
  save(lease: Lease, experiment: Experiment | null, recovery?: RecoveryWrite): Promise<void>;
  renew(lease: Lease, leaseMs?: number): Promise<void>;
  bindSession(
    lease: Lease,
    field: "coordinatorSession" | "writerSession",
    session: string,
  ): Promise<Experiment>;
  release(lease: Lease): Promise<void>;
  active(): Promise<Active | null>;
  purge(options?: { recordsOnly?: boolean }): Promise<number>;
  secret(): Promise<string>;
}
