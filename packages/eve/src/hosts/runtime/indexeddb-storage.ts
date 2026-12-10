import type { SessionStorage, StoredEntry } from "#hosts/fenced/storage.js";

const STORE_NAME = "kv";
const DB_VERSION = 1;

interface StoredRow {
  readonly key: string;
  readonly value: string;
  readonly version: number;
}

export interface IndexedDbRequest<T = unknown> {
  readonly result: T;
  readonly error: unknown;
  onsuccess: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface IndexedDbOpenRequest extends IndexedDbRequest<IndexedDbDatabase> {
  onupgradeneeded: ((event: unknown) => void) | null;
}

export interface IndexedDbObjectStore {
  get(key: string): IndexedDbRequest;
  put(value: unknown): IndexedDbRequest;
  delete(key: string): IndexedDbRequest;
  getAllKeys(): IndexedDbRequest<readonly unknown[]>;
}

export interface IndexedDbTransaction {
  readonly error?: unknown;
  objectStore(name: string): IndexedDbObjectStore;
  oncomplete: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onabort: ((event: unknown) => void) | null;
}

export interface IndexedDbDatabase {
  readonly objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string, options?: { readonly keyPath?: string }): unknown;
  transaction(name: string, mode: "readonly" | "readwrite"): IndexedDbTransaction;
  close(): void;
  onclose?: ((event: unknown) => void) | null;
  onversionchange?: ((event: unknown) => void) | null;
}

export interface IndexedDbFactory {
  open(name: string, version?: number): IndexedDbOpenRequest;
}

interface IndexedDbGlobals {
  readonly indexedDB?: IndexedDbFactory;
}

function requestPromise<T>(request: IndexedDbRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function transactionDone(tx: IndexedDbTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

export function createIndexedDbStorage(
  databaseName = "eve-sessions",
  factory?: IndexedDbFactory,
): SessionStorage {
  const idb = factory ?? (globalThis as IndexedDbGlobals).indexedDB;
  if (idb === undefined) {
    throw new Error(
      "indexedDb() requires a browser or runtime with globalThis.indexedDB. Use memory(), sqlite(), postgres(), supabase(), upstash(), or vercel() on the server.",
    );
  }

  let dbPromise: Promise<IndexedDbDatabase> | undefined;
  let closed = false;
  const keyLocks = new Map<string, Promise<unknown>>();

  const openDb = (): Promise<IndexedDbDatabase> => {
    if (closed) return Promise.reject(new Error("IndexedDB session storage has been closed."));
    dbPromise ??= new Promise<IndexedDbDatabase>((resolve, reject) => {
      const req = idb.open(databaseName, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "key" });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => {
          dbPromise = undefined;
        };
        db.onversionchange = () => {
          dbPromise = undefined;
          db.close();
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = undefined;
        reject(req.error ?? new Error(`Failed to open IndexedDB database "${databaseName}".`));
      };
    });
    return dbPromise;
  };

  const serializedKey = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = keyLocks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tracked = next
      .catch(() => undefined)
      .finally(() => {
        if (keyLocks.get(key) === tracked) keyLocks.delete(key);
      });
    keyLocks.set(key, tracked);
    return next;
  };

  return {
    cas(key, expectedVersion, value) {
      return serializedKey(key, async () => {
        const db = await openDb();
        return await new Promise<
          { readonly ok: true; readonly version: string } | { readonly ok: false }
        >((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, "readwrite");
          const store = tx.objectStore(STORE_NAME);
          let outcome: { readonly ok: true; readonly version: string } | { readonly ok: false } = {
            ok: false,
          };
          tx.oncomplete = () => resolve(outcome);
          tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
          tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
          const getReq = store.get(key);
          getReq.onerror = () => reject(getReq.error ?? new Error("IndexedDB get failed."));
          getReq.onsuccess = () => {
            const existing = getReq.result as StoredRow | undefined;
            if (expectedVersion === null) {
              if (existing !== undefined) return;
              store.put({ key, value, version: 1 } satisfies StoredRow);
              outcome = { ok: true, version: "1" };
              return;
            }
            if (existing === undefined || String(existing.version) !== expectedVersion) return;
            const nextVersion = existing.version + 1;
            store.put({ key, value, version: nextVersion } satisfies StoredRow);
            outcome = { ok: true, version: String(nextVersion) };
          };
        });
      });
    },
    close() {
      closed = true;
      void dbPromise?.then((db) => db.close()).catch(() => undefined);
    },
    async delete(key) {
      const db = await openDb();
      const tx = db.transaction(STORE_NAME, "readwrite");
      const done = transactionDone(tx);
      tx.objectStore(STORE_NAME).delete(key);
      await done;
    },
    async deletePrefix(prefix) {
      const keys = await this.list(prefix);
      if (keys.length === 0) return;
      const db = await openDb();
      const tx = db.transaction(STORE_NAME, "readwrite");
      const done = transactionDone(tx);
      const store = tx.objectStore(STORE_NAME);
      for (const key of keys) store.delete(key);
      await done;
    },
    async get(key): Promise<StoredEntry | undefined> {
      const db = await openDb();
      const tx = db.transaction(STORE_NAME, "readonly");
      const row = (await requestPromise(tx.objectStore(STORE_NAME).get(key))) as
        | StoredRow
        | undefined;
      return row === undefined ? undefined : { value: row.value, version: String(row.version) };
    },
    async list(prefix) {
      const db = await openDb();
      const tx = db.transaction(STORE_NAME, "readonly");
      const all = await requestPromise(tx.objectStore(STORE_NAME).getAllKeys());
      return all
        .map((key) => String(key))
        .filter((key) => key.startsWith(prefix))
        .sort();
    },
  };
}
