import { parse, stringify } from "#compiled/devalue/index.js";
import { utf8Bytes, utf8String } from "#shared/bytes.js";

const REDUCERS: Record<string, (value: unknown) => unknown> = {
  URL: (value) => (value instanceof URL ? value.href : undefined),
};

const REVIVERS: Record<string, (value: unknown) => unknown> = {
  URL: (value) => new URL(value as string),
};

export function encodeWire(value: unknown): string {
  return stringify(value, REDUCERS);
}

export function decodeWire<T>(serialized: string): T {
  return parse(serialized, REVIVERS) as T;
}

export function encodeWireBytes(value: unknown): Uint8Array {
  return utf8Bytes(encodeWire(value));
}

export function decodeWireBytes<T>(bytes: Uint8Array): T {
  return decodeWire<T>(utf8String(bytes));
}
