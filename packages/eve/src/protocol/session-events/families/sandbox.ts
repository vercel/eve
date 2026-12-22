import type { Envelope } from "../envelope.js";

/** Raw compute and network usage reported by a sandbox provider for one stopped run. */
export interface SandboxUsage {
  /** Provider-assigned identifier for the stopped compute session, when available. */
  readonly providerSessionId?: string;
  /** Wall-clock duration of the stopped run, in milliseconds. */
  readonly durationMs?: number;
  /** Active CPU time consumed during the run, in milliseconds. */
  readonly activeCpuMs?: number;
  /** Virtual CPUs allocated to the run. */
  readonly vcpus?: number;
  /** Provisioned memory allocated to the run, in megabytes. */
  readonly memoryMb?: number;
  /** Region where the run executed. */
  readonly region?: string;
  /** Total inbound network bytes observed during the run. */
  readonly networkIngressBytes?: number;
  /** Total outbound network bytes observed during the run. */
  readonly networkEgressBytes?: number;
}

/**
 * Why a sandbox run stopped. Open string: `"idle"`, `"requested"`, `"session-end"`, `"deleted"`,
 * `"timeout"`, or `"stopped"` (when a prior stop was observed out of band) today.
 */
export type SandboxStopReason =
  | "idle"
  | "requested"
  | "session-end"
  | "deleted"
  | "timeout"
  | "stopped"
  | (string & {});

/** The payload of `sandbox.stopped`: raw compute usage reported when one sandbox run ended. */
export interface SandboxStoppedData {
  readonly provider: string;
  readonly reason: SandboxStopReason;
  readonly usage: SandboxUsage;
}

/** Informational fact recording raw compute usage for one stopped sandbox run. */
export type SandboxStopped = Envelope<"sandbox.stopped", SandboxStoppedData>;

/** Any fact in the `sandbox` family. */
export type SandboxFact = SandboxStopped;
