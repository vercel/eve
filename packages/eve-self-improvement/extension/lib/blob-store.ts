import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { BlobNotFoundError, BlobPreconditionFailedError, del, get, list, put } from "@vercel/blob";
import type { FrictionReport } from "./friction-types.js";
import { digest } from "./config.js";
import type { RecoveryWrite, Storage } from "./storage.js";
import type { Active, Experiment, Lease, Observation } from "./types.js";

export interface BlobObject {
  text: string;
  etag: string;
}
export interface BlobObjects {
  read(path: string): Promise<BlobObject | null>;

  write(path: string, text: string, etag: string | null, ttlDays?: number): Promise<boolean>;
  remove(path: string, etag: string): Promise<boolean>;
  list(
    prefix: string,
    cursor?: string,
  ): Promise<{ objects: { path: string; etag: string }[]; cursor?: string }>;
}

/** @internal */
export function blobObjects(
  sdk: { get: typeof get; put: typeof put; del: typeof del; list: typeof list } = {
    get,
    put,
    del,
    list,
  },
): BlobObjects {
  const objects: BlobObjects = {
    async read(path) {
      const result = await sdk.get(path, {
        access: "private",
        useCache: false,
        headers: { "accept-encoding": "identity" },
        abortSignal: AbortSignal.timeout(30000),
      });
      if (!result) return null;
      if (result.statusCode !== 200) throw new Error("Expected fresh Blob content");

      if (!result.blob.etag || /^W\//i.test(result.blob.etag))
        throw new Error("Blob did not return a strong origin ETag");
      return { text: await new Response(result.stream).text(), etag: result.blob.etag };
    },
    async write(path, text, etag, ttlDays) {
      try {
        const options: Parameters<typeof sdk.put>[2] = {
          access: "private",
          addRandomSuffix: false,
          contentType: "application/json",
          allowOverwrite: etag !== null,
          abortSignal: AbortSignal.timeout(30000),
        };
        if (etag !== null) options.ifMatch = etag;
        if (ttlDays) options.ttlDays = ttlDays;
        await sdk.put(path, text, options);
        return true;
      } catch (error) {
        if (error instanceof BlobPreconditionFailedError) return false;

        if (etag === null) {
          const existing = await objects.read(path);
          if (existing) return existing.text === text;
        }
        throw error;
      }
    },
    async remove(path, etag) {
      try {
        await sdk.del(path, { ifMatch: etag, abortSignal: AbortSignal.timeout(30000) });
        return true;
      } catch (error) {
        if (error instanceof BlobPreconditionFailedError || error instanceof BlobNotFoundError)
          return false;
        throw error;
      }
    },
    async list(prefix, cursor) {
      const page = await sdk.list({
        prefix,
        cursor,
        limit: 1000,
        abortSignal: AbortSignal.timeout(30000),
      });
      if (page.hasMore && !page.cursor)
        throw new Error("Blob listing omitted its continuation cursor");
      return {
        objects: page.blobs.map((blob) => ({ path: blob.pathname, etag: blob.etag })),
        cursor: page.hasMore ? page.cursor : undefined,
      };
    },
  };
  return objects;
}

const DAY = 86400000;
const MAX_PURGE_OBJECTS = 2000;
const HOUR = 3600000;
const MAX_OBSERVATIONS = 50000;
const MAX_OBJECT_READS = 10000;
interface Entry {
  value: unknown;
  expiresAt: number;
}
interface Control {
  version: 1;
  revision: string;
  fence: number;
  owner: string | null;
  until: number;
  experiment: Experiment | null;
  records: Record<string, Entry>;
}
interface Batch {
  values: Observation[];
  expiresAt: number;
  index: string;
}
function failureName(error: unknown): string {
  if (!(error instanceof Error)) return "UnknownError";
  return error.name !== "Error" ? error.name : error.constructor.name;
}
function parseIndexPath(path: string): { at: number; expiry: number; hash: string } | null {
  const filename = path.split("/").at(-1);
  if (!filename) return null;
  const parts = filename.split("_");
  if (parts.length !== 3) return null;
  const [atText, expiryText, hash] = parts;
  const at = Number(atText);
  const expiry = Number(expiryText);
  if (!atText || !expiryText || !Number.isFinite(at) || !Number.isFinite(expiry) || !hash)
    return null;
  return { at, expiry, hash };
}
function parseBatch(text: string): Batch | null {
  try {
    const parsed = JSON.parse(text) as Partial<Batch> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.expiresAt !== "number" ||
      !Number.isFinite(parsed.expiresAt) ||
      typeof parsed.index !== "string" ||
      !Array.isArray(parsed.values) ||
      !parsed.values.length ||
      parsed.values.some((value) => !value || typeof value !== "object")
    )
      return null;
    return parsed as Batch;
  } catch {
    return null;
  }
}
function isLegacySample(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as { value?: unknown; values?: unknown } | null;
    return !!parsed && typeof parsed === "object" && "value" in parsed && !("values" in parsed);
  } catch {
    return false;
  }
}
const initial = (): Control => ({
  version: 1,
  revision: "",
  fence: 0,
  owner: null,
  until: 0,
  experiment: null,
  records: {},
});
function isRecoveryKey(key: string) {
  return key.startsWith("recovery:");
}
function activeRecoveryRevision(entry: Entry | undefined, now: number): string | null | undefined {
  if (!entry || entry.expiresAt <= now) return null;
  const value = entry.value as { revision?: unknown } | null;
  return value && typeof value === "object" && typeof value.revision === "string"
    ? value.revision
    : undefined;
}

export class BlobStore implements Storage {
  readonly prefix: string;
  constructor(
    readonly objects: BlobObjects,
    readonly scope: string,
    readonly retentionDays = 7,
    readonly ledgerDays = 90,
    readonly now = Date.now,
  ) {
    this.prefix = `eve-self-improvement/${encodeURIComponent(scope)}/`;
  }
  private async control() {
    const object = await this.objects.read(`${this.prefix}control.json`);
    if (!object) return { state: initial(), etag: null };
    const state = JSON.parse(object.text) as Control;
    if (
      state.version !== 1 ||
      !Number.isSafeInteger(state.fence) ||
      !state.records ||
      typeof state.revision !== "string"
    )
      throw new Error("Unsupported or corrupt self-improvement Blob state");
    return { state, etag: object.etag };
  }
  private async change<T>(update: (state: Control) => { value: T; write: boolean }): Promise<T> {
    for (let attempt = 0; attempt < 24; attempt++) {
      const { state, etag } = await this.control();
      const result = update(state);
      if (!result.write) return result.value;
      state.revision = randomUUID();
      try {
        if (await this.objects.write(`${this.prefix}control.json`, JSON.stringify(state), etag))
          return result.value;

        if ((await this.control()).state.revision === state.revision) return result.value;
      } catch (error) {
        if ((await this.control()).state.revision === state.revision) return result.value;
        throw error;
      }
      await delay(Math.min(50, attempt * 3) + Math.random() * 10);
    }
    throw new Error("Self-improvement Blob contention; retry after reconciling stored state");
  }
  private checkLease(state: Control, lease: Lease) {
    if (state.owner !== lease.owner || state.fence !== lease.fence || state.until <= this.now())
      throw new Error(
        "Self-improvement lease expired or was superseded; reconcile before retrying",
      );
  }
  async hasRecord(key: string): Promise<boolean> {
    const { state } = await this.control();
    return key === "active" ? state.fence > 0 : Object.hasOwn(state.records, key);
  }
  async get<T>(key: string): Promise<T | null> {
    const { state } = await this.control();
    if (key === "active") return state.experiment as T | null;
    const entry = Object.hasOwn(state.records, key) ? state.records[key] : undefined;
    return entry && entry.expiresAt > this.now() ? (entry.value as T) : null;
  }
  async put(key: string, value: unknown, days = this.ledgerDays): Promise<void> {
    if (key === "active") throw new Error("Use fenced save for the active experiment");
    if (isRecoveryKey(key)) throw new Error("Use fenced save for recovery pointers");
    await this.change((state) => {
      Object.defineProperty(state.records, key, {
        value: { value, expiresAt: this.now() + days * DAY },
        enumerable: true,
        writable: true,
        configurable: true,
      });
      return { value: undefined, write: true };
    });
  }
  async list<T>(prefix: string, limit = 100): Promise<T[]> {
    const { state } = await this.control();
    const entries = Object.entries(state.records).filter(
      ([key, entry]) => key.startsWith(prefix) && entry.expiresAt > this.now(),
    );
    if (state.fence && "active".startsWith(prefix))
      entries.push(["active", { value: state.experiment, expiresAt: Infinity }]);
    const time = (entry: Entry) => {
      const value = entry.value as { updatedAt?: number; createdAt?: number } | null;
      return value?.updatedAt ?? value?.createdAt ?? 0;
    };
    return entries
      .sort(([a, x], [b, y]) => time(y) - time(x) || a.localeCompare(b))
      .slice(0, limit)
      .map(([, entry]) => entry.value as T);
  }
  async acquire(owner: string, leaseMs = 3600000): Promise<Active | null> {
    return this.change((state) => {
      if (state.owner && state.until > this.now()) return { value: null, write: false };
      if (!Number.isSafeInteger(state.fence + 1))
        throw new Error("Self-improvement fencing counter exhausted");
      state.fence++;
      state.owner = owner;
      state.until = this.now() + leaseMs;
      return {
        value: {
          lease: { owner, fence: state.fence, until: state.until },
          experiment: state.experiment,
        },
        write: true,
      };
    });
  }
  async save(lease: Lease, experiment: Experiment | null, recovery?: RecoveryWrite): Promise<void> {
    if (recovery && !isRecoveryKey(recovery.key))
      throw new Error("Recovery ledger writes require a recovery: key");
    await this.change((state) => {
      this.checkLease(state, lease);
      const expiresAt = this.now() + this.ledgerDays * DAY;
      if (recovery) {
        const currentRevision = activeRecoveryRevision(state.records[recovery.key], this.now());
        if (currentRevision !== recovery.expected)
          throw new Error("Self-improvement recovery pointer changed; reconcile before retrying");
        state.records[recovery.key] = { value: recovery.value, expiresAt };
      }
      state.experiment = experiment;
      state.records[experiment ? `experiment:${experiment.id}` : "last-idle"] = {
        value: experiment,
        expiresAt,
      };
      return { value: undefined, write: true };
    });
  }
  async renew(lease: Lease, leaseMs = 3600000): Promise<void> {
    await this.change((state) => {
      this.checkLease(state, lease);
      state.until = this.now() + leaseMs;
      return { value: undefined, write: true };
    });
  }
  async bindSession(
    lease: Lease,
    field: "coordinatorSession" | "writerSession",
    session: string,
  ): Promise<Experiment> {
    return this.change((state) => {
      this.checkLease(state, lease);
      const e = state.experiment;
      if (!e || (e[field] && e[field] !== session))
        throw new Error(
          "Another delegated session already owns this evolution stage, or the lease expired",
        );
      if (e[field] === session) return { value: e, write: false };
      e[field] = session;
      return { value: e, write: true };
    });
  }
  async release(lease: Lease): Promise<void> {
    await this.change((state) => {
      if (state.owner !== lease.owner || state.fence !== lease.fence)
        return { value: undefined, write: false };
      state.owner = null;
      state.until = 0;
      return { value: undefined, write: true };
    });
  }
  async active(): Promise<Active | null> {
    const { state } = await this.control();
    return state.experiment
      ? {
          experiment: state.experiment,
          lease: { owner: state.owner!, fence: state.fence, until: state.until },
        }
      : null;
  }
  private ttl(expiresAt: number) {
    return Math.max(1, Math.ceil((expiresAt - this.now()) / DAY) + 1);
  }
  private async index(sample: { expiresAt: number; index: string }) {
    if (sample.expiresAt > this.now())
      await this.objects.write(sample.index, "{}", null, this.ttl(sample.expiresAt) + 1);
  }
  async markFriction(week: number, marks: readonly string[]): Promise<void> {
    const prefix = `${this.prefix}friction/${week}/`;
    const ttl = this.ttl(week * 1000 + 14 * DAY);
    await Promise.all(
      marks.map(async (mark) => {
        const path = prefix + mark;
        if (!(await this.objects.write(path, "{}", null, ttl)) && !(await this.objects.read(path)))
          throw new Error("Friction membership was not recorded");
      }),
    );
  }
  async frictionMarks(week: number, limit: number): Promise<string[]> {
    const prefix = `${this.prefix}friction/${week}/`;
    const marks: string[] = [];
    for await (const page of this.pages(prefix)) {
      for (const item of page) {
        marks.push(item.path.slice(prefix.length));
        if (marks.length >= limit) return marks;
      }
    }
    return marks;
  }
  async sealFriction(report: FrictionReport): Promise<FrictionReport> {
    const key = `friction:${report.window.from}`;
    return this.change<FrictionReport>((state) => {
      const saved = state.records[key];
      if (saved) return { value: saved.value as FrictionReport, write: false };
      state.records[key] = { value: report, expiresAt: this.now() + this.ledgerDays * DAY };
      return { value: report, write: true };
    });
  }
  async observe(value: Observation): Promise<void> {
    await this.observeMany([value]);
  }
  async observeMany(values: readonly Observation[]): Promise<void> {
    const hours = new Map<number, Observation[]>();
    for (const value of values) {
      if (value.at + this.retentionDays * DAY <= this.now()) continue;
      const hour = Math.floor(value.at / HOUR);
      const group = hours.get(hour);
      if (group) group.push(value);
      else hours.set(hour, [value]);
    }
    await Promise.all(
      [...hours.values()].map(async (group) => {
        group.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
        const first = group[0]!;
        const key = digest(["batch", ...group.map((value) => value.id)]);
        const expiresAt = first.at + this.retentionDays * DAY;
        const batch: Batch = {
          values: group,
          expiresAt,
          index: `${this.prefix}index/${new Date(first.at).toISOString().slice(0, 10)}/${first.at}_${expiresAt}_${key}.json`,
        };
        const path = `${this.prefix}observations/${key}.json`;
        if (await this.objects.write(path, JSON.stringify(batch), null, this.ttl(expiresAt))) {
          await this.index(batch);
          return;
        }
        const saved = await this.objects.read(path);
        const parsed = saved && parseBatch(saved.text);
        if (!parsed) throw new Error("Observation batch write was not confirmed");
        await this.index(parsed);
      }),
    );
  }

  private async *pages(prefix: string) {
    let cursor: string | undefined;
    do {
      const page = await this.objects.list(prefix, cursor);
      yield page.objects;
      if (page.cursor && page.cursor === cursor) throw new Error("Blob listing did not advance");
      cursor = page.cursor;
    } while (cursor);
  }
  private async readWithRetry(path: string): Promise<BlobObject | null> {
    try {
      return await this.objects.read(path);
    } catch {
      await delay(50);
      return await this.objects.read(path);
    }
  }
  async observations(
    from: number,
    to: number,
  ): Promise<{ values: Observation[]; complete: boolean; reasons?: string[] }> {
    if (to <= from) return { values: [], complete: true };
    const started = Date.now();
    const earliest = from - HOUR;
    const first = Math.floor(earliest / DAY),
      last = Math.floor((to - 1) / DAY);

    const prefixes =
      last - first <= 32
        ? Array.from(
            { length: last - first + 1 },
            (_, i) =>
              `${this.prefix}index/${new Date((first + i) * DAY).toISOString().slice(0, 10)}/`,
          )
        : [`${this.prefix}index/`];
    const markers: { path: string; at: number; hash: string }[] = [];
    for (const prefix of prefixes)
      for await (const page of this.pages(prefix))
        for (const object of page) {
          const parsed = parseIndexPath(object.path);
          if (parsed && parsed.at >= earliest && parsed.at < to && parsed.expiry > this.now())
            markers.push({ path: object.path, at: parsed.at, hash: parsed.hash });
        }
    markers.sort((a, b) => b.at - a.at);
    const values: Observation[] = [],
      seen = new Set<string>(),
      failures = new Map<string, number>();
    const fail = (reason: string): null => {
      failures.set(reason, (failures.get(reason) ?? 0) + 1);
      return null;
    };
    let read = 0;
    while (read < markers.length && read < MAX_OBJECT_READS && values.length < MAX_OBSERVATIONS) {
      const chunk = markers.slice(read, Math.min(read + 16, MAX_OBJECT_READS));
      read += chunk.length;
      const settled = await Promise.allSettled(
        chunk.map(async (marker) => {
          const object = await this.readWithRetry(`${this.prefix}observations/${marker.hash}`);
          if (!object) return fail("missing body");
          const sample = parseBatch(object.text);
          if (!sample && isLegacySample(object.text))
            return fail("single-observation object from before batching");
          if (!sample || sample.index !== marker.path) return fail("unmatched body");
          return sample;
        }),
      );
      for (const outcome of settled) {
        if (outcome.status !== "fulfilled") {
          fail(failureName(outcome.reason));
          continue;
        }
        const sample = outcome.value;
        if (!sample || sample.expiresAt <= this.now()) continue;
        for (const value of sample.values)
          if (value.at >= from && value.at < to && !seen.has(value.id)) {
            seen.add(value.id);
            values.push(value);
          }
      }
    }
    const reasons: string[] = [];
    if (read < markers.length)
      reasons.push(
        `Turn telemetry read ${values.length} observations from the newest ${read} of ${markers.length} stored objects; objects before ${new Date(markers[read - 1]!.at).toISOString()} were not read`,
      );
    const failed = [...failures.values()].reduce((sum, count) => sum + count, 0);
    if (failed) {
      const byReason = [...failures.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([reason, count]) => `${count}× ${reason}`);
      reasons.push(
        `Turn telemetry could not read ${failed} of ${read} stored objects: ${byReason.join(", ")}`,
      );
    }
    if (reasons.length)
      console.warn("[self-improvement] observation reads incomplete:", {
        listed: markers.length,
        read,
        failed: Object.fromEntries(failures),
        durationMs: Date.now() - started,
      });
    return {
      values: values.sort((a, b) => a.at - b.at),
      complete: reasons.length === 0,
      ...(reasons.length && { reasons }),
    };
  }
  async secret(): Promise<string> {
    const path = `${this.prefix}secret.json`;
    for (let attempt = 0; attempt < 3; attempt++) {
      const existing = await this.objects.read(path);
      if (existing) return parseSecret(existing.text);
      const created = JSON.stringify({ version: 1, key: randomBytes(32).toString("hex") });
      if (await this.objects.write(path, created, null)) return parseSecret(created);
    }
    throw new Error("Self-improvement Blob contention while creating the pseudonymization key");
  }
  async purge(options: { recordsOnly?: boolean } = {}): Promise<number> {
    const now = this.now();
    let removed = await this.change((state) => {
      let count = 0;
      for (const [key, entry] of Object.entries(state.records))
        if (entry.expiresAt <= now) {
          delete state.records[key];
          count++;
        }
      return { value: count, write: count > 0 };
    });
    if (options.recordsOnly) return removed;

    const expiredMarkers: { path: string; etag: string }[] = [];
    const expiredHashes = new Set<string>();
    const liveMarkersByHash = new Map<string, { path: string; etag: string }[]>();

    for await (const page of this.pages(`${this.prefix}index/`))
      for (const item of page) {
        const parsed = parseIndexPath(item.path);
        if (!parsed) continue;
        if (parsed.expiry <= now) {
          expiredMarkers.push(item);
          expiredHashes.add(parsed.hash);
        } else {
          const markers = liveMarkersByHash.get(parsed.hash);
          if (markers) markers.push(item);
          else liveMarkersByHash.set(parsed.hash, [item]);
        }
      }

    const observationByHash = new Map<string, { path: string; etag: string }>();
    for await (const page of this.pages(`${this.prefix}observations/`))
      for (const item of page) {
        const hash = item.path.split("/").at(-1);
        if (hash) observationByHash.set(hash, item);
      }

    let ops = 0;
    const takeBudget = <T>(items: T[]) => {
      const remaining = MAX_PURGE_OBJECTS - ops;
      if (remaining <= 0) return [];
      const slice = items.slice(0, remaining);
      ops += slice.length;
      return slice;
    };
    const runBatches = async <T>(items: T[], worker: (item: T) => Promise<void>) => {
      for (let i = 0; i < items.length; i += 16)
        await Promise.allSettled(items.slice(i, i + 16).map(worker));
    };

    await runBatches(takeBudget(expiredMarkers), async (item) => {
      await this.objects.remove(item.path, item.etag);
    });

    const expiredBodies: { path: string; etag: string }[] = [];
    for (const hash of expiredHashes) {
      if (liveMarkersByHash.has(hash)) continue;
      const body = observationByHash.get(hash);
      if (body) expiredBodies.push(body);
    }
    await runBatches(takeBudget(expiredBodies), async (item) => {
      if (await this.objects.remove(item.path, item.etag)) removed++;
    });

    const markersToCheck: { hash: string; markers: { path: string; etag: string }[] }[] = [];
    for (const [hash, markers] of liveMarkersByHash)
      if (!observationByHash.has(hash) || markers.length > 1)
        markersToCheck.push({ hash, markers });

    await runBatches(takeBudget(markersToCheck), async ({ hash, markers }) => {
      const body = await this.objects.read(`${this.prefix}observations/${hash}`);
      const sample = body ? parseBatch(body.text) : null;
      const canonical = sample && sample.expiresAt > now ? sample.index : null;
      for (const marker of markers)
        if (marker.path !== canonical)
          await this.objects.remove(marker.path, marker.etag).catch(() => false);
    });

    const unindexedBodies: { path: string; etag: string }[] = [];
    for (const [hash, item] of observationByHash)
      if (!liveMarkersByHash.has(hash) && !expiredHashes.has(hash)) unindexedBodies.push(item);

    await runBatches(takeBudget(unindexedBodies), async (item) => {
      const object = await this.objects.read(item.path);
      if (!object) return;
      const sample = parseBatch(object.text);
      if (sample && sample.expiresAt <= now && (await this.objects.remove(item.path, object.etag)))
        removed++;
    });

    return removed;
  }
}
function parseSecret(text: string): string {
  const value = JSON.parse(text) as { version?: unknown; key?: unknown };
  if (value.version !== 1 || typeof value.key !== "string" || value.key.length < 32)
    throw new Error("Unsupported or corrupt self-improvement pseudonymization key");
  return value.key;
}
