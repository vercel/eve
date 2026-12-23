import { describe, expect, it } from "vitest";

import {
  decodeEveBlobUri,
  encodeEveBlobUri,
  isValidBlobId,
  normalizeAndSpillMessageContent,
  parseMultipartUpload,
  resolveAttachmentLimits,
} from "#hosts/runtime/attachments.js";
import {
  acceptsNdjsonStream,
  isMultipartRequest,
  mergeExposeHeaders,
  parseFollowParam,
  parseIncludeTailIndexParam,
  parsePostStartIndex,
  parseStartIndexValue,
  parseTurnMetadataValue,
} from "#protocol/session-http.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import {
  createJsonSchemaValidator,
  JsonSchemaValidationLimitError,
} from "#tools/json-schema-validator.js";

interface Rng {
  next(): number;
  int(min: number, maxInclusive: number): number;
  bool(probability: number): boolean;
  pick<T>(items: readonly T[]): T;
}

function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    bool: (probability) => next() < probability,
    int: (min, maxInclusive) => min + Math.floor(next() * (maxInclusive - min + 1)),
    next,
    pick: (items) => items[Math.floor(next() * items.length)]!,
  };
}

function genSchemaAndMatchingValue(
  rng: Rng,
  depth = 0,
): { readonly schema: JsonObject; readonly valid: JsonValue; readonly invalid: JsonValue } {
  const kind =
    depth >= 3
      ? rng.pick(["string", "integer", "number", "boolean", "null", "enum"] as const)
      : rng.pick([
          "string",
          "integer",
          "number",
          "boolean",
          "null",
          "enum",
          "array",
          "object",
          "anyOf",
        ] as const);

  if (kind === "string") {
    const minLength = rng.int(1, 3);
    const maxLength = minLength + rng.int(1, 4);
    const valid = "a".repeat(minLength);
    return {
      invalid: rng.bool(0.5) ? 42 : "x".repeat(maxLength + 2),
      schema: { maxLength, minLength, type: "string" },
      valid,
    };
  }
  if (kind === "integer") {
    const minimum = rng.int(-10, 5);
    const maximum = minimum + rng.int(2, 20);
    const valid = rng.int(minimum, maximum);
    return {
      invalid: rng.bool(0.5) ? valid + 0.5 : maximum + 1,
      schema: { maximum, minimum, type: "integer" },
      valid,
    };
  }
  if (kind === "number") {
    const minimum = rng.int(-10, 5);
    const maximum = minimum + rng.int(2, 20);
    return {
      invalid: minimum - 1,
      schema: { maximum, minimum, type: "number" },
      valid: minimum + 0.5,
    };
  }
  if (kind === "boolean") {
    return { invalid: "true", schema: { type: "boolean" }, valid: rng.bool(0.5) };
  }
  if (kind === "null") {
    return { invalid: false, schema: { type: "null" }, valid: null };
  }
  if (kind === "enum") {
    const choices: JsonValue[] = ["alpha", "beta", 7, true];
    return {
      invalid: "gamma",
      schema: { enum: choices },
      valid: rng.pick(choices),
    };
  }
  if (kind === "array") {
    const item = genSchemaAndMatchingValue(rng, depth + 1);
    const minItems = rng.int(1, 2);
    const maxItems = minItems + 2;
    return {
      invalid: [],
      schema: { items: item.schema, maxItems, minItems, type: "array" },
      valid: Array.from({ length: minItems }, () => item.valid),
    };
  }
  if (kind === "anyOf") {
    const a = genSchemaAndMatchingValue(rng, depth + 1);
    const b = genSchemaAndMatchingValue(rng, depth + 1);
    return {
      invalid: { __never_matches__: [1, 2, 3] },
      schema: { anyOf: [a.schema, b.schema] },
      valid: rng.bool(0.5) ? a.valid : b.valid,
    };
  }

  const propKeys = ["k0", "k1", "constructor", "toString"];
  const count = rng.int(1, 3);
  const properties: Record<string, JsonObject> = {};
  const required: string[] = [];
  const validObj: Record<string, JsonValue> = {};
  let firstReq: string | undefined;
  for (let i = 0; i < count; i += 1) {
    const key = propKeys[i]!;
    const sub = genSchemaAndMatchingValue(rng, depth + 1);
    properties[key] = sub.schema;
    if (i === 0 || rng.bool(0.5)) {
      required.push(key);
      firstReq ??= key;
    }
    validObj[key] = sub.valid;
  }
  const invalidObj: Record<string, JsonValue> = { ...validObj };
  if (firstReq !== undefined) delete invalidObj[firstReq];
  return {
    invalid: invalidObj,
    schema: {
      additionalProperties: false,
      properties,
      required,
      type: "object",
    },
    valid: validObj,
  };
}

function assertNoPrototypePollution(): void {
  const proto = Object.prototype as Record<string, unknown>;
  expect(proto.polluted).toBeUndefined();
  expect(proto.isAdmin).toBeUndefined();
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
}

const DEFAULT_SEEDS = 120;
const SEEDS = Number(process.env.DST_SEEDS ?? DEFAULT_SEEDS);
const BASE_SEED = 20_264_100;

describe("compact JSON Schema validator & HTTP/multipart boundary property fuzzers", () => {
  it(`validates ${SEEDS} randomly generated schemas/payloads soundly without crashes or prototype pollution`, () => {
    for (let s = 0; s < SEEDS; s += 1) {
      const rng = mulberry32(BASE_SEED + s);
      const { invalid, schema, valid } = genSchemaAndMatchingValue(rng);
      const validate = createJsonSchemaValidator(schema, undefined, { failClosed: true });

      const okRes = validate(valid);
      expect(
        "issues" in okRes && okRes.issues,
        `seed=${BASE_SEED + s} valid value rejected for schema=${JSON.stringify(schema)} value=${JSON.stringify(valid)}`,
      ).toBeFalsy();

      const badRes = validate(invalid);
      if (
        !("anyOf" in schema) &&
        !(
          typeof invalid === "object" &&
          invalid !== null &&
          !Array.isArray(invalid) &&
          Object.keys(invalid).length === 0 &&
          !("required" in schema)
        )
      ) {
        expect(
          "issues" in badRes && (badRes.issues?.length ?? 0) > 0,
          `seed=${BASE_SEED + s} invalid value accepted for schema=${JSON.stringify(schema)} value=${JSON.stringify(invalid)}`,
        ).toBe(true);
      }
    }
    assertNoPrototypePollution();
  });

  it("handles pathological adversarial schemas and payloads in bounded time with zero crashes, zero prototype pollution, and sound non-finite rejection", () => {
    const directCycle = createJsonSchemaValidator({ $ref: "#" }, undefined, { failClosed: true });
    expect(directCycle({ a: 1 })).toBeDefined();

    const mutualCycle = createJsonSchemaValidator(
      {
        $defs: {
          a: { $ref: "#/$defs/b" },
          b: { $ref: "#/$defs/a" },
        },
        $ref: "#/$defs/a",
      },
      undefined,
      { failClosed: true },
    );
    expect(mutualCycle({ x: 1 })).toBeDefined();

    const unevalCycle = createJsonSchemaValidator(
      { $ref: "#", unevaluatedProperties: false },
      undefined,
      { failClosed: true },
    );
    const unevalRes = unevalCycle({ x: 1 });
    expect("issues" in unevalRes && (unevalRes.issues?.length ?? 0) > 0).toBe(true);

    let deepSchema: JsonObject = { type: "string" };
    let deepValue: unknown = "leaf";
    for (let i = 0; i < 100; i += 1) {
      deepSchema = { properties: { n: deepSchema }, required: ["n"], type: "object" };
      deepValue = { n: deepValue };
    }
    const deepValidator = createJsonSchemaValidator(deepSchema, undefined, { failClosed: true });
    const deepRes = deepValidator(deepValue);
    expect("issues" in deepRes && (deepRes.issues?.length ?? 0) > 0).toBe(true);

    const blowupDefs: Record<string, JsonObject> = {
      s0: { type: "string" },
    };
    for (let i = 1; i <= 18; i += 1) {
      blowupDefs[`s${i}`] = {
        allOf: [
          { anyOf: [{ $ref: `#/$defs/s${i - 1}` }, { $ref: `#/$defs/s${i - 1}` }] },
          { oneOf: [{ $ref: `#/$defs/s${i - 1}` }, { type: "number" }] },
        ],
      };
    }
    const blowupValidator = createJsonSchemaValidator(
      { $defs: blowupDefs, $ref: "#/$defs/s18" },
      undefined,
      { failClosed: true },
    );
    const blowupRes = blowupValidator("hello");
    expect("issues" in blowupRes && (blowupRes.issues?.length ?? 0) > 0).toBe(true);

    const protoSchema = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"object","default":{"polluted":true}},"constructor":{"type":"string","default":"safe"},"toString":{"type":"number","default":1},"valueOf":{"type":"boolean","default":true}}}',
    ) as JsonObject;
    const protoValidator = createJsonSchemaValidator(protoSchema, undefined, { failClosed: true });
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
    const protoRes = protoValidator(protoPayload);
    expect("value" in protoRes).toBe(true);
    assertNoPrototypePollution();

    const untypedNumericBounds = createJsonSchemaValidator({ maximum: 10, minimum: 0 }, undefined, {
      failClosed: true,
    });
    for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const res = untypedNumericBounds(nonFinite);
      expect(
        "issues" in res && (res.issues?.length ?? 0) > 0,
        `non-finite number ${String(nonFinite)} must be rejected by { minimum: 0, maximum: 10 }`,
      ).toBe(true);
    }

    const emptySchema = createJsonSchemaValidator({}, undefined, { failClosed: true });
    for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const res = emptySchema(nonFinite);
      expect(
        "issues" in res && (res.issues?.length ?? 0) > 0,
        `non-finite number ${String(nonFinite)} is not a valid JSON value`,
      ).toBe(true);
    }

    const nestedNonFinite = createJsonSchemaValidator(
      { properties: { x: {} }, type: "object" },
      undefined,
      { failClosed: true },
    );
    const nestedRes = nestedNonFinite({ x: Number.NaN });
    expect("issues" in nestedRes && (nestedRes.issues?.length ?? 0) > 0).toBe(true);

    const sparse: unknown[] = [];
    sparse[1] = "ok";
    sparse.length = 4;
    const arrValidator = createJsonSchemaValidator(
      { items: { type: "string" }, type: "array" },
      undefined,
      { failClosed: true },
    );
    const sparseRes = arrValidator(sparse);
    expect("issues" in sparseRes && (sparseRes.issues?.length ?? 0) > 0).toBe(true);

    const emojiValidator = createJsonSchemaValidator(
      { maxLength: 1, minLength: 1, type: "string" },
      undefined,
      { failClosed: true },
    );
    expect("value" in emojiValidator("😀")).toBe(true);

    const invalidRegex = createJsonSchemaValidator(
      { pattern: "[unclosed(", type: "string" },
      undefined,
      { failClosed: true },
    );
    const invalidRegexRes = invalidRegex("abc");
    expect("issues" in invalidRegexRes && (invalidRegexRes.issues?.length ?? 0) > 0).toBe(true);

    const backtrackingRegex = createJsonSchemaValidator(
      { pattern: "^(a+)+$", type: "string" },
      undefined,
      { failClosed: true },
    );
    const backtrackingRes = backtrackingRegex(`${"a".repeat(40)}!`);
    expect("issues" in backtrackingRes && (backtrackingRes.issues?.length ?? 0) > 0).toBe(true);

    const arrayDefaultSchema: JsonObject = {
      items: { properties: { fill: { default: { nested: "x" } } }, type: "object" },
      type: "array",
    };
    const validateOnly = createJsonSchemaValidator(arrayDefaultSchema, undefined, {
      applyDefaults: false,
      failClosed: true,
    });
    const validateOnlyInput = [{}];
    const validateOnlyRes = validateOnly(validateOnlyInput);
    expect("value" in validateOnlyRes && validateOnlyRes.value === validateOnlyInput).toBe(true);
    expect(validateOnlyInput).toEqual([{}]);

    const withDefaults = createJsonSchemaValidator(arrayDefaultSchema, undefined, {
      failClosed: true,
    });
    const withDefaultsRes = withDefaults([{}]);
    expect("value" in withDefaultsRes && withDefaultsRes.value).toEqual([
      { fill: { nested: "x" } },
    ]);

    const throwingDeep = createJsonSchemaValidator(deepSchema, undefined, {
      failClosed: true,
      throwOnLimit: true,
    });
    expect(() => throwingDeep(deepValue)).toThrow(JsonSchemaValidationLimitError);

    const throwingBudget = createJsonSchemaValidator(
      { items: { type: "integer" }, type: "array" },
      undefined,
      { applyDefaults: false, failClosed: true, throwOnLimit: true },
    );
    expect(() => throwingBudget(Array.from({ length: 100_000 }, () => 1))).toThrow(
      JsonSchemaValidationLimitError,
    );

    assertNoPrototypePollution();
  });

  it(`fuzzes protocol/session-http.ts parsers across ${SEEDS} seeded & adversarial inputs without uncaught crashes`, () => {
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    const throwingToJson = {
      toJSON() {
        throw new Error("boom");
      },
    };

    const adversarialMetadata: unknown[] = [
      undefined,
      null,
      true,
      false,
      0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "string",
      [],
      [1, 2],
      new Date(),
      new Map([["a", 1]]),
      new Set([1]),
      /regex/,
      { big: 1n },
      circular,
      throwingToJson,
      Object.create(null),
      JSON.parse('{"__proto__":{"polluted":true},"ok":1}'),
      { huge: "x".repeat(70_000) },
      { nested: { ok: true, n: 42 } },
    ];

    for (const raw of adversarialMetadata) {
      const res = parseTurnMetadataValue(raw);
      expect(typeof res.ok).toBe("boolean");
      if (res.ok && res.value !== undefined) {
        expect(typeof res.value).toBe("object");
        expect(res.value).not.toBeNull();
        expect(Array.isArray(res.value)).toBe(false);
      }
    }
    expect(parseTurnMetadataValue(new Date()).ok).toBe(false);
    expect(parseTurnMetadataValue(circular).ok).toBe(false);
    expect(parseTurnMetadataValue({ big: 1n }).ok).toBe(false);
    expect(parseTurnMetadataValue(throwingToJson).ok).toBe(false);
    expect(parseTurnMetadataValue({ huge: "x".repeat(70_000) }).ok).toBe(false);
    expect(parseTurnMetadataValue({ ok: true }).ok).toBe(true);
    assertNoPrototypePollution();

    const rng = mulberry32(BASE_SEED + 7_777);
    const corpus = [
      null,
      "",
      "0",
      "-0",
      "-1",
      "42",
      "9007199254740991",
      "9007199254740992",
      "-9007199254740992",
      "1e5",
      "0x10",
      " 1 ",
      "1.5",
      "NaN",
      "Infinity",
      "--1",
      "+1",
      "٩",
      "a".repeat(256),
    ];
    for (const raw of corpus) {
      const parsed = parseStartIndexValue(raw);
      if (typeof parsed === "number") {
        expect(Number.isSafeInteger(parsed)).toBe(true);
      }
    }
    for (let i = 0; i < SEEDS; i += 1) {
      const s = rng.pick(corpus) ?? String(rng.int(-1_000_000, 1_000_000));
      const url = new URL(
        `https://eve.local/eve/v1/session/s1?startIndex=${encodeURIComponent(s)}&follow=${rng.pick(["0", "1", "true", "false", "weird"])}&includeTailIndex=${rng.pick(["0", "1", "true", "false"])}`,
      );
      const req = new Request(url, {
        headers: {
          accept: rng.pick(["application/x-ndjson", "application/json", "*/*", ""]),
          "content-type": rng.pick([
            "multipart/form-data; boundary=abc",
            "MULTIPART/FORM-DATA; boundary=x",
            "application/json",
            "",
          ]),
        },
      });
      const postIdx = parsePostStartIndex(req, url);
      if (postIdx !== undefined) {
        expect(Number.isSafeInteger(postIdx)).toBe(true);
        expect(postIdx).toBeGreaterThanOrEqual(0);
      }
      expect(typeof parseFollowParam(url)).toBe("boolean");
      expect(typeof parseIncludeTailIndexParam(url)).toBe("boolean");
      expect(typeof isMultipartRequest(req)).toBe("boolean");
      expect(typeof acceptsNdjsonStream(req)).toBe("boolean");
      expect(
        typeof mergeExposeHeaders(
          rng.pick([undefined, "", "X-Foo, x-bar, , X-FOO"]),
          "x-eve-session-id",
          "X-EVE-SESSION-ID",
        ),
      ).toBe("string");
    }
  });

  it(`fuzzes hosts/runtime/attachments.ts URI, inline attachment, and multipart parsers across ${SEEDS} malformed & adversarial inputs`, async () => {
    const rng = mulberry32(BASE_SEED + 9_999);
    const limits = resolveAttachmentLimits({
      maxFileBytes: 1_024,
      maxFiles: 3,
      maxTotalBytes: 2_048,
      spillThresholdBytes: 256,
    });

    const uriCases: unknown[] = [
      null,
      undefined,
      123,
      "",
      "eve-blob://",
      "eve-blob://attachment/",
      "eve-blob://attachment/s1/../../etc/passwd?bytes=1&sha256=abc",
      "eve-blob://attachment/%E0%A4%A/blob1?bytes=1&sha256=abc",
      "eve-blob://attachment/s1/blob1?bytes=-1&sha256=abc",
      "eve-blob://attachment/s1/blob1?bytes=NaN&sha256=abc",
      "eve-blob://attachment/s1/blob1?bytes=1.5&sha256=abc",
      "eve-blob://attachment/s1/blob1?bytes=1&sha256=",
      "eve-blob://other/s1/blob1?bytes=1&sha256=abc",
      encodeEveBlobUri("sess-1", { bytes: 12, id: "blob_1.bin", sha256: "deadbeef" }),
    ];
    for (const u of uriCases) {
      const decoded = decodeEveBlobUri(u);
      if (decoded !== undefined) {
        expect(isValidBlobId(decoded.ref.id)).toBe(true);
        expect(decoded.ref.bytes).toBeGreaterThanOrEqual(0);
      }
    }
    expect(isValidBlobId("../escape")).toBe(false);
    expect(isValidBlobId("")).toBe(false);
    expect(isValidBlobId("a".repeat(300))).toBe(false);

    const adversarialPayloads: unknown[] = [
      null,
      undefined,
      "",
      123,
      [],
      [null],
      [{ type: "unknown" }],
      [{ text: 123, type: "text" }],
      [{ data: "eve-blob://attachment/s1/b1?bytes=1&sha256=a", type: "file" }],
      [{ data: "EVE-BLOB://attachment/s1/b1?bytes=1&sha256=a", type: "file" }],
      [{ data: "https://example.com/secret.png", type: "image" }],
      [{ data: "file:///etc/passwd", type: "file" }],
      [{ data: "data:text/plain;base64,!!!invalid!!!", type: "file" }],
      [{ data: "data:text/plain,%ZZ%invalid", type: "file" }],
      [{ data: "data:no-comma", type: "file" }],
      [{ data: "not valid base64 @@@@", type: "file" }],
      [{ data: new Uint8Array(2_000), type: "file" }],
      Array.from({ length: 5 }, () => ({ data: new Uint8Array(10), type: "file" })),
      Array.from({ length: 100 }, () => ({ text: "hi", type: "text" })),
      [{ data: "aGVsbG8=", mediaType: "text/html\r\nX-Evil: 1", type: "file" }],
    ];
    for (const raw of adversarialPayloads) {
      const res = await normalizeAndSpillMessageContent({
        blobs: undefined,
        limits,
        raw,
        sessionId: "fuzz-sess",
      });
      expect(typeof res.ok).toBe("boolean");
      if (!res.ok) {
        expect([400, 413]).toContain(res.status);
      }
    }

    const forbiddenRes = await normalizeAndSpillMessageContent({
      blobs: undefined,
      limits,
      raw: [{ data: "eve-blob://attachment/s1/b1?bytes=1&sha256=a", type: "file" }],
      sessionId: "fuzz-sess",
    });
    expect(forbiddenRes.ok).toBe(false);

    const multipartCases: { readonly body: string | Uint8Array; readonly contentType: string }[] = [
      { body: "", contentType: "multipart/form-data" },
      {
        body: '--abc\r\nContent-Disposition: form-data; name="text"\r\n\r\ntruncated',
        contentType: "multipart/form-data; boundary=abc",
      },
      { body: new Uint8Array(300_000), contentType: "multipart/form-data; boundary=abc" },
      {
        body: [
          "--b1",
          'Content-Disposition: form-data; name="outputSchema"',
          "",
          "{bad json",
          "--b1--",
          "",
        ].join("\r\n"),
        contentType: "multipart/form-data; boundary=b1",
      },
      {
        body: [
          "--b2",
          'Content-Disposition: form-data; name="answers"',
          "",
          "[unclosed",
          "--b2--",
          "",
        ].join("\r\n"),
        contentType: "multipart/form-data; boundary=b2",
      },
      {
        body: [
          "--b3",
          'Content-Disposition: form-data; name="file"; filename="big.bin"',
          "Content-Type: application/octet-stream",
          "",
          "x".repeat(2_000),
          "--b3--",
          "",
        ].join("\r\n"),
        contentType: "multipart/form-data; boundary=b3",
      },
    ];

    const fuzzMultipartRuns = Math.min(SEEDS, 60);
    for (let i = 0; i < fuzzMultipartRuns; i += 1) {
      const len = rng.int(0, 128);
      const bytes = new Uint8Array(len);
      for (let j = 0; j < len; j += 1) bytes[j] = rng.int(0, 255);
      multipartCases.push({
        body: bytes,
        contentType: rng.pick([
          "multipart/form-data; boundary=fuzz",
          "multipart/form-data",
          "application/octet-stream",
        ]),
      });
    }

    for (const c of multipartCases) {
      const req = new Request("https://eve.local/eve/v1/session", {
        body: c.body,
        headers: { "content-type": c.contentType },
        method: "POST",
      });
      const res = await parseMultipartUpload({
        blobs: undefined,
        limits,
        request: req,
        resolveSessionId: async (id) => ({ ok: true, sessionId: id ?? "fuzz-sess" }),
      });
      expect(typeof res.ok).toBe("boolean");
      if (!res.ok) {
        expect([400, 413]).toContain(res.response.status);
      }
    }
    assertNoPrototypePollution();
  });
});
