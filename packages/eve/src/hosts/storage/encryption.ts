import { base64ToBytes, bytesToBase64 } from "#shared/bytes.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import type { PlatformBlobStore } from "./blobs.js";

const NONCE_BYTES = 12;
const TAG_BITS = 128;
const KEY_BYTES = 32;
const STORAGE_PREFIX = "enc1:";
const ENVELOPE = new TextEncoder().encode("encr");
const BLOB_ENVELOPE = new TextEncoder().encode("encb");
const utf8 = new TextEncoder();

export interface EncryptedBlobStoreOptions {
  readonly secret: Uint8Array | CryptoKey;
  readonly salt?: string;
}

export interface EncryptedStorageOptions {
  readonly secret: Uint8Array | CryptoKey;
  readonly scope?: "session" | "global";
  readonly salt?: string;
}

export interface WorldCipher {
  readonly encrypted: boolean;
  seal(plaintext: Uint8Array, context?: string): Promise<Uint8Array>;
  open(payload: Uint8Array, context?: string): Promise<Uint8Array>;
  name(label: string): Promise<string>;
}

export interface WorldCipherOptions {
  readonly runId: string;
  readonly key: Uint8Array | undefined;
  readonly required?: boolean;
  readonly bindRunId?: boolean;
}

function toBytes(value: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(value);
}

async function seal(key: CryptoKey, plaintext: Uint8Array, aad?: Uint8Array): Promise<Uint8Array> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = await crypto.subtle.encrypt(
    {
      iv: nonce,
      name: "AES-GCM",
      tagLength: TAG_BITS,
      ...(aad !== undefined && { additionalData: toBytes(aad) }),
    },
    key,
    toBytes(plaintext),
  );
  const out = new Uint8Array(NONCE_BYTES + sealed.byteLength);
  out.set(nonce);
  out.set(new Uint8Array(sealed), NONCE_BYTES);
  return out;
}

async function open(
  key: CryptoKey,
  payload: Uint8Array,
  aad: Uint8Array | undefined,
  what: string,
): Promise<Uint8Array> {
  if (payload.byteLength < NONCE_BYTES + TAG_BITS / 8) {
    throw new Error(`Encrypted ${what} is truncated (${payload.byteLength} bytes).`);
  }
  try {
    const plain = await crypto.subtle.decrypt(
      {
        iv: toBytes(payload.subarray(0, NONCE_BYTES)),
        name: "AES-GCM",
        tagLength: TAG_BITS,
        ...(aad !== undefined && { additionalData: toBytes(aad) }),
      },
      key,
      toBytes(payload.subarray(NONCE_BYTES)),
    );
    return new Uint8Array(plain);
  } catch {
    throw new Error(
      `Failed to decrypt ${what}: the AES-256-GCM tag did not verify (tampered ciphertext, wrong key, or a row moved from another key).`,
    );
  }
}

function assertKeyMaterial(material: Uint8Array): void {
  if (material.byteLength !== KEY_BYTES) {
    throw new Error(
      `Encryption keys must be exactly ${KEY_BYTES} bytes, got ${material.byteLength}.`,
    );
  }
}

async function hkdfKey(secret: Uint8Array | CryptoKey): Promise<CryptoKey> {
  if (!(secret instanceof Uint8Array)) return secret;
  assertKeyMaterial(secret);
  return crypto.subtle.importKey("raw", toBytes(secret), "HKDF", false, ["deriveKey"]);
}

function derive(base: CryptoKey, salt: string, info: string, usage: "aes" | "hmac") {
  return crypto.subtle.deriveKey(
    { hash: "SHA-256", info: utf8.encode(info), name: "HKDF", salt: utf8.encode(salt) },
    base,
    usage === "aes"
      ? { length: 256, name: "AES-GCM" }
      : { hash: "SHA-256", length: 256, name: "HMAC" },
    false,
    usage === "aes" ? ["encrypt", "decrypt"] : ["sign"],
  );
}

export function sessionIdOfStorageKey(key: string): string | undefined {
  for (const prefix of ["session:", "tasks:"]) {
    if (key.startsWith(prefix)) return key.slice(prefix.length);
  }
  if (key.startsWith("lines:")) {
    const end = key.indexOf("/", "lines:".length);
    return end === -1 ? key.slice("lines:".length) : key.slice("lines:".length, end);
  }
  return undefined;
}

export function encryptedStorage(
  inner: SessionStorage,
  options: EncryptedStorageOptions,
): SessionStorage {
  const salt = options.salt ?? "eve.encryptedStorage.v1";
  const base = hkdfKey(options.secret);
  const keys = new Map<string, Promise<CryptoKey>>();
  const keyFor = (storageKey: string): Promise<CryptoKey> => {
    const sessionId = options.scope === "global" ? undefined : sessionIdOfStorageKey(storageKey);
    const info = sessionId === undefined ? "global" : `session:${sessionId}`;
    let key = keys.get(info);
    if (key === undefined) {
      if (keys.size >= 4096) keys.delete(keys.keys().next().value!);
      key = base.then((hkdf) => derive(hkdf, salt, info, "aes"));
      keys.set(info, key);
    }
    return key;
  };
  const encryptValue = async (key: string, value: string) =>
    `${STORAGE_PREFIX}${bytesToBase64(await seal(await keyFor(key), utf8.encode(value), utf8.encode(key)))}`;
  const decryptValue = async (key: string, value: string) => {
    if (!value.startsWith(STORAGE_PREFIX)) {
      throw new Error(`Refusing to read unencrypted value for storage key "${key}".`);
    }
    const bytes = base64ToBytes(value.slice(STORAGE_PREFIX.length));
    const plain = await open(await keyFor(key), bytes, utf8.encode(key), `storage key "${key}"`);
    return new TextDecoder().decode(plain);
  };
  return {
    async cas(key, expectedVersion, value) {
      return inner.cas(key, expectedVersion, await encryptValue(key, value));
    },
    ...(inner.casMany !== undefined && {
      async casMany(ops) {
        const encrypted = await Promise.all(
          ops.map(async (op) => ({ ...op, value: await encryptValue(op.key, op.value) })),
        );
        return inner.casMany!(encrypted);
      },
    }),
    close: inner.close?.bind(inner),
    delete: (key) => inner.delete(key),
    ...(inner.deletePrefix !== undefined && {
      deletePrefix: (prefix: string) => inner.deletePrefix!(prefix),
    }),
    async get(key) {
      const entry = await inner.get(key);
      if (entry === undefined) return undefined;
      return { value: await decryptValue(key, entry.value), version: entry.version };
    },
    list: (prefix) => inner.list(prefix),
  };
}

function startsWithPrefix(payload: Uint8Array, prefix: Uint8Array): boolean {
  return (
    payload.byteLength >= prefix.byteLength &&
    prefix.every((byte, index) => payload[index] === byte)
  );
}

function startsWithEnvelope(payload: Uint8Array): boolean {
  return startsWithPrefix(payload, ENVELOPE);
}

export function encryptedBlobStore(
  inner: PlatformBlobStore,
  options: EncryptedBlobStoreOptions,
): PlatformBlobStore {
  const salt = options.salt ?? "eve.encryptedBlobStore.v1";
  const base = hkdfKey(options.secret);
  const keys = new Map<string, Promise<CryptoKey>>();
  const keyFor = (sessionId: string): Promise<CryptoKey> => {
    const info = sessionId.length > 0 ? `blob:session:${sessionId}` : "blob:global";
    let key = keys.get(info);
    if (key === undefined) {
      if (keys.size >= 4096) keys.delete(keys.keys().next().value!);
      key = base.then((hkdf) => derive(hkdf, salt, info, "aes"));
      keys.set(info, key);
    }
    return key;
  };
  const aadOf = (sessionId: string, context: string) => utf8.encode(`${sessionId}\n${context}`);

  return {
    ...(inner.delete !== undefined && {
      delete: (id: string, meta?: Parameters<NonNullable<PlatformBlobStore["delete"]>>[1]) =>
        inner.delete!(id, meta),
    }),
    async get(ref, meta) {
      const payload = await inner.get(ref, meta);
      if (!startsWithPrefix(payload, BLOB_ENVELOPE)) {
        throw new Error(
          `Refusing to read unencrypted blob "${ref.id}" for session "${meta.sessionId}".`,
        );
      }
      const key = await keyFor(meta.sessionId);
      return await open(
        key,
        payload.subarray(BLOB_ENVELOPE.byteLength),
        aadOf(meta.sessionId, meta.context),
        `blob "${ref.id}"`,
      );
    },
    async put(plaintext, meta) {
      const key = await keyFor(meta.sessionId);
      const sealed = await seal(key, plaintext, aadOf(meta.sessionId, meta.context));
      const payload = new Uint8Array(BLOB_ENVELOPE.byteLength + sealed.byteLength);
      payload.set(BLOB_ENVELOPE);
      payload.set(sealed, BLOB_ENVELOPE.byteLength);
      return await inner.put(payload, meta);
    },
  };
}

export function wrapWorldCipherBlobs(
  inner: PlatformBlobStore,
  cipher: WorldCipher,
): PlatformBlobStore {
  if (!cipher.encrypted) return inner;
  return {
    ...(inner.delete !== undefined && {
      delete: (id: string, meta?: Parameters<NonNullable<PlatformBlobStore["delete"]>>[1]) =>
        inner.delete!(id, meta),
    }),
    async get(ref, meta) {
      const payload = await inner.get(ref, meta);
      return await cipher.open(payload, `blob:${meta.context}:${meta.sessionId}`);
    },
    async put(plaintext, meta) {
      const sealed = await cipher.seal(plaintext, `blob:${meta.context}:${meta.sessionId}`);
      return await inner.put(sealed, meta);
    },
  };
}

export async function resolveWorldCipher(options: WorldCipherOptions): Promise<WorldCipher> {
  const { key: material, runId } = options;
  if (material === undefined) {
    if (options.required === true) {
      throw new Error(
        `Workflow run "${runId}" requires encryption, but getEncryptionKeyForRun() returned no key. Refusing to read or write plaintext.`,
      );
    }
    return {
      encrypted: false,
      name: async (label) => label.replace(/[^A-Za-z0-9_-]/g, "_"),
      async open(payload) {
        if (startsWithEnvelope(payload)) {
          throw new Error(
            `Workflow run "${runId}" holds an encrypted payload, but no encryption key is configured.`,
          );
        }
        return payload;
      },
      seal: async (plaintext) => plaintext,
    };
  }
  assertKeyMaterial(material);
  const raw = toBytes(material);
  const [aes, hkdf] = await Promise.all([
    crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]),
    crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]),
  ]);
  const mac = await derive(hkdf, "eve.worldCipher.v1", "names", "hmac");
  const aadOf = (context?: string) =>
    options.bindRunId === false && context === undefined
      ? undefined
      : utf8.encode(options.bindRunId === false ? context! : `${runId}\n${context ?? ""}`);
  return {
    encrypted: true,
    async name(label) {
      const digest = new Uint8Array(await crypto.subtle.sign("HMAC", mac, utf8.encode(label)));
      return Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
      );
    },
    async open(payload, context) {
      if (!startsWithEnvelope(payload)) {
        throw new Error(
          `Refusing an unencrypted payload on encrypted Workflow run "${runId}" (expected an "encr" envelope).`,
        );
      }
      return open(
        aes,
        payload.subarray(ENVELOPE.byteLength),
        aadOf(context),
        `run "${runId}" payload`,
      );
    },
    async seal(plaintext, context) {
      const sealed = await seal(aes, plaintext, aadOf(context));
      const out = new Uint8Array(ENVELOPE.byteLength + sealed.byteLength);
      out.set(ENVELOPE);
      out.set(sealed, ENVELOPE.byteLength);
      return out;
    },
  };
}

export type WorldEncryption =
  | "auto"
  | "required"
  | "off"
  | { readonly key: Uint8Array | CryptoKey; readonly require?: boolean };

export interface WorldEncryptionPolicy {
  readonly keyOf?: (
    runId: string,
    context?: { readonly deploymentId?: string },
  ) => Promise<Uint8Array | undefined>;
  readonly required: boolean;
}

const RUN_KEY_SALT = utf8.encode("eve.worldRuntime.v1");

function staticRunKeys(secret: Uint8Array | CryptoKey): (runId: string) => Promise<Uint8Array> {
  if (secret instanceof Uint8Array) assertKeyMaterial(secret);
  const base =
    secret instanceof Uint8Array
      ? crypto.subtle.importKey("raw", toBytes(secret), "HKDF", false, ["deriveBits"])
      : Promise.resolve(secret);
  return async (runId) => {
    try {
      const bits = await crypto.subtle.deriveBits(
        { hash: "SHA-256", info: utf8.encode(runId), name: "HKDF", salt: RUN_KEY_SALT },
        await base,
        KEY_BYTES * 8,
      );
      return new Uint8Array(bits);
    } catch (error) {
      throw new Error(
        "encryption.key must be a 32-byte Uint8Array or an HKDF CryptoKey imported with the deriveBits usage.",
        { cause: error },
      );
    }
  };
}

export function resolveWorldEncryption(
  config: {
    readonly encryption?: WorldEncryption;
    readonly getEncryptionKeyForRun?: (
      runId: string,
      context?: { readonly deploymentId?: string },
    ) => Promise<Uint8Array | undefined>;
    readonly requireEncryption?: boolean;
  },
  world: {
    readonly getEncryptionKeyForRun?: (
      runId: string,
      context?: { readonly deploymentId?: string },
    ) => Promise<Uint8Array | undefined>;
  },
): WorldEncryptionPolicy {
  const mode = config.encryption ?? "auto";
  if (mode === "off") return { required: false };
  if (typeof mode === "object") {
    return { keyOf: staticRunKeys(mode.key), required: mode.require !== false };
  }
  const keyOf =
    config.getEncryptionKeyForRun ??
    (world.getEncryptionKeyForRun === undefined
      ? undefined
      : (runId: string, context?: { readonly deploymentId?: string }) =>
          world.getEncryptionKeyForRun!(runId, context));
  if (mode === "required" && keyOf === undefined) {
    throw new Error(
      'encryption: "required" needs a key, but this World exposes no getEncryptionKeyForRun and no key was given. Pass encryption: { key } with a 32-byte key, or use a World that provides per-run keys, such as @workflow/world-vercel.',
    );
  }
  return {
    keyOf,
    required: mode === "required" || keyOf !== undefined || config.requireEncryption === true,
  };
}
