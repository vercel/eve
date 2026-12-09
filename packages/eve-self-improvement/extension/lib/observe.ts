import { createHmac } from "node:crypto";
import { defineState } from "eve/context";
import {
  configuredHmacSecret,
  hmacSecret,
  namespace,
  rememberGeneratedSecret,
  type Config,
} from "./config.js";
import { store, storageBackend, type Storage } from "./store.js";
import type { Observation } from "./types.js";

const PURGE_INTERVAL_MS = 3_600_000;
const purgedAt = new Map<string, number>();
export async function purgeExpired(c: Config, backend: Storage = store(c)): Promise<void> {
  const now = Date.now();
  if ((purgedAt.get(backend.scope) ?? 0) > now - PURGE_INTERVAL_MS) return;
  purgedAt.set(backend.scope, now);
  try {
    const last = await backend.get<number>("purge:last");
    if (typeof last === "number" && last > now - PURGE_INTERVAL_MS) {
      purgedAt.set(backend.scope, last);
      return;
    }
    await backend.put("purge:last", now);
    await backend.purge({ recordsOnly: storageBackend(c) === "blob" });
  } catch {
    purgedAt.delete(backend.scope);
  }
}

export const feedbackScope = defineState<{
  current: string | null;
  previous: string | null;
  currentTargets: string[];
  previousTargets: string[];
  pendingObservations?: Observation[];
}>("feedback-scope", () => ({
  current: null,
  previous: null,
  currentTargets: [],
  previousTargets: [],
  pendingObservations: [],
}));

const loadingSecrets = new Map<string, Promise<string>>();
export async function ensurePseudonymKey(c: Config): Promise<void> {
  if (configuredHmacSecret(c) !== undefined) return;
  const scope = namespace(c);
  let loading = loadingSecrets.get(scope);
  if (!loading) {
    loading = store(c).secret();
    loadingSecrets.set(scope, loading);
    loading.catch(() => loadingSecrets.delete(scope));
  }
  rememberGeneratedSecret(c, await loading);
}
export function pseudonym(c: Config, value: string): string {
  return createHmac("sha256", hmacSecret(c)).update(value).digest("hex").slice(0, 32);
}
export function fingerprint(c: Config, input: unknown): string {
  return pseudonym(c, JSON.stringify(input) ?? "undefined");
}
export function pseudonymizeObservation(
  c: Config,
  value: Omit<Observation, "session" | "turn" | "principal"> & {
    session: string;
    turn: string;
    principal: string;
  },
): Observation {
  const delegated = value.delegated && {
    parent: pseudonym(c, value.delegated.parent),
    root: pseudonym(c, value.delegated.root),
  };
  return {
    ...value,
    ...(delegated && { delegated }),
    id: pseudonym(c, value.id),
    session: pseudonym(c, value.session),
    turn: pseudonym(c, value.turn),
    principal: pseudonym(c, value.principal),
  };
}
export async function observe(
  c: Config,
  value: Omit<Observation, "session" | "turn" | "principal"> & {
    session: string;
    turn: string;
    principal: string;
  },
): Promise<void> {
  await ensurePseudonymKey(c);
  const backend = store(c);
  await backend.observe(pseudonymizeObservation(c, value));
  await purgeExpired(c, backend);
}
export type ObserveBatchResult = {
  readonly status: "ok" | "aborted" | "failed";
  readonly unwritten: number;
};

function awaitChunkWithSignal<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<{ readonly aborted: true } | { readonly aborted: false; readonly value: T }> {
  if (signal === undefined) return work.then((value) => ({ aborted: false as const, value }));
  if (signal.aborted) {
    void work.catch(() => {});
    return Promise.resolve({ aborted: true as const });
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      void work.catch(() => {});
      resolve({ aborted: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve({ aborted: false, value });
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function observeBatch(
  c: Config,
  samples: readonly Observation[],
  options: { readonly concurrency?: number; readonly signal?: AbortSignal } = {},
): Promise<ObserveBatchResult> {
  if (samples.length === 0) return { status: "ok", unwritten: 0 };
  const concurrency = options.concurrency ?? 8;
  const backend = store(c);
  if (backend.observeMany) {
    const settled = await awaitChunkWithSignal(
      backend.observeMany(samples).then(
        () => true,
        () => false,
      ),
      options.signal,
    );
    if (settled.aborted) return { status: "aborted", unwritten: samples.length };
    if (!settled.value) return { status: "failed", unwritten: samples.length };
    if (!options.signal?.aborted)
      await awaitChunkWithSignal(purgeExpired(c, backend), options.signal);
    return { status: "ok", unwritten: 0 };
  }
  let failed = false;
  let written = 0;
  for (let i = 0; i < samples.length; i += concurrency) {
    if (options.signal?.aborted) {
      return { status: failed ? "failed" : "aborted", unwritten: samples.length - written };
    }
    const chunk = samples.slice(i, i + concurrency);
    const settled = await awaitChunkWithSignal(
      Promise.allSettled(chunk.map((sample) => backend.observe(sample))),
      options.signal,
    );
    if (settled.aborted) {
      return { status: failed ? "failed" : "aborted", unwritten: samples.length - written };
    }
    const rejected = settled.value.filter((result) => result.status === "rejected").length;
    written += chunk.length - rejected;
    if (rejected > 0) failed = true;
    if (rejected === chunk.length) break;
  }
  if (written > 0 && !options.signal?.aborted) {
    await awaitChunkWithSignal(purgeExpired(c, backend), options.signal);
  }
  return { status: failed ? "failed" : "ok", unwritten: samples.length - written };
}
