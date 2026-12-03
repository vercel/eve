import { emptySessionView, foldEvents, type JsonValue } from "eve/events";
import type { SandboxCommandResult, SandboxProcess, SandboxSession } from "eve/sandbox";
import type { WorkflowStepToolContext } from "eve/tools";
import type { ApprovalContext } from "eve/tools/approval";

import type { slackVideoRenderer } from "../extension/lib/slack.ts";
import type {
  GenerateVideoToolInput,
  ImageModelLike,
  VideoModelLike,
} from "../extension/lib/types.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const hex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
const pad = (h: Uint8Array) => {
  const b = new Uint8Array(185 * 1024);
  b.set(h);
  return b;
};

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.byteLength, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

export function isoBox(type: string, ...parts: readonly Uint8Array[]): Uint8Array {
  const payload = concatBytes(...parts);
  const out = new Uint8Array(8 + payload.byteLength);
  new DataView(out.buffer).setUint32(0, out.byteLength, false);
  out.set(enc(type), 4);
  out.set(payload, 8);
  return out;
}

function ftypBox(brand: string): Uint8Array {
  const b = new Uint8Array(16);
  new DataView(b.buffer).setUint32(0, 16, false);
  b.set(enc(`ftyp${brand}`), 4);
  return b;
}

export const PNG_BYTES = hex("89504e470d0a1a0a0000000d");
export const JPEG_BYTES = hex("ffd8ffe000104a464946");
export const WEBP_BYTES = hex("524946460400000057454250");
export const GIF_BYTES = hex("4749463839610100");
export const AVIF_BYTES = ftypBox("avif");
export const HEIC_BYTES = ftypBox("heic");
export const MP4_BYTES = hex("000000186674797069736f6d00000200");
export const MOV_BYTES = hex("00000014667479707174202000000000");
export const WEBM_BYTES = hex("1a45dfa39f428681");
export const MP3_BYTES = hex("4944330300000000");
export const WAV_BYTES = hex("524946460400000057415645");
export const createLargePng = () => pad(PNG_BYTES);
export const createLargeMp4 = () => pad(MP4_BYTES);
export const createSizedPng = (bytes: number) => {
  const b = new Uint8Array(bytes);
  b.set(PNG_BYTES);
  return b;
};

export function createPngWithDimensions(width: number, height: number): Uint8Array {
  const png = new Uint8Array(24);
  png.set(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 0);
  png.set(enc("IHDR"), 12);
  const dv = new DataView(png.buffer);
  dv.setUint32(16, width, false);
  dv.setUint32(20, height, false);
  return png;
}

export function createJpegWithDimensions(width: number, height: number, sof = 0xc0): Uint8Array {
  const seg = new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0x00,
    0x04,
    0x00,
    0x00,
    0xff,
    sof,
    0x00,
    0x0b,
    0x08,
    0,
    0,
    0,
    0,
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xd9,
  ]);
  const dv = new DataView(seg.buffer);
  dv.setUint16(13, height, false);
  dv.setUint16(15, width, false);
  return seg;
}

export function createRichMp4(
  o: Partial<{
    width: number;
    height: number;
    durationSeconds: number;
    hasAudio: boolean;
    videoCodec: string;
    audioCodec: string;
    version: 0 | 1;
    timescale: number;
    matrix: readonly number[];
    brand: string;
    includeFtyp: boolean;
  }> = {},
): Uint8Array {
  const [width, height, durationSeconds, hasAudio] = [
    o.width ?? 1280,
    o.height ?? 720,
    o.durationSeconds ?? 6.5,
    o.hasAudio ?? true,
  ];
  const [videoCodec, audioCodec, ver, ts] = [
    o.videoCodec ?? "avc1",
    o.audioCodec ?? "mp4a",
    o.version ?? 0,
    o.timescale ?? 1000,
  ];
  const mvhdBuf = new Uint8Array(ver === 0 ? 20 : 32);
  mvhdBuf[0] = ver;
  const mvhdDv = new DataView(mvhdBuf.buffer);
  if (ver === 0) {
    mvhdDv.setUint32(12, ts, false);
    mvhdDv.setUint32(16, Math.round(durationSeconds * ts), false);
  } else {
    mvhdDv.setUint32(20, ts, false);
    mvhdDv.setBigUint64(24, BigInt(Math.round(durationSeconds * ts)), false);
  }

  const makeTrak = (handler: "vide" | "soun", fourcc: string, w: number, h: number) => {
    const mOff = ver === 0 ? 40 : 52;
    const tkhdBuf = new Uint8Array(ver === 0 ? 84 : 96);
    tkhdBuf[0] = ver;
    const dv = new DataView(tkhdBuf.buffer);
    const mat = o.matrix ?? [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
    for (let i = 0; i < 9; i += 1) dv.setInt32(mOff + i * 4, mat[i], false);
    dv.setUint32(mOff + 36, w * 65536, false);
    dv.setUint32(mOff + 40, h * 65536, false);
    const hdlrBuf = new Uint8Array(12);
    hdlrBuf.set(enc(handler), 8);
    const stsdBuf = new Uint8Array(16);
    const stsdDv = new DataView(stsdBuf.buffer);
    stsdDv.setUint32(4, 1, false);
    stsdDv.setUint32(8, 8, false);
    stsdBuf.set(enc(fourcc), 12);
    return isoBox(
      "trak",
      isoBox("tkhd", tkhdBuf),
      isoBox(
        "mdia",
        isoBox("hdlr", hdlrBuf),
        isoBox("minf", isoBox("stbl", isoBox("stsd", stsdBuf))),
      ),
    );
  };

  const tracks = [makeTrak("vide", videoCodec, width, height)];
  if (hasAudio) tracks.push(makeTrak("soun", audioCodec, 0, 0));
  const moov = isoBox("moov", isoBox("mvhd", mvhdBuf), ...tracks);
  if (o.includeFtyp === false) return moov;
  const brand = o.brand ?? "isom";
  return concatBytes(isoBox("ftyp", enc(`${brand}\x00\x00\x02\x00${brand}`)), moov);
}

export function createRichWebm(
  o: Partial<{
    width: number;
    height: number;
    durationSeconds: number;
    hasAudio: boolean;
    videoCodec: string;
    audioCodec: string;
    unknownSegmentSize: boolean;
    float32Duration: boolean;
  }> = {},
): Uint8Array {
  const [width, height, durationSeconds, hasAudio] = [
    o.width ?? 1280,
    o.height ?? 720,
    o.durationSeconds ?? 4.5,
    o.hasAudio ?? true,
  ];
  const [videoCodec, audioCodec] = [o.videoCodec ?? "V_VP9", o.audioCodec ?? "A_OPUS"];

  const vint = (len: number) =>
    len < 127 ? new Uint8Array([0x80 | len]) : new Uint8Array([0x40 | (len >> 8), len & 0xff]);
  const el = (id: readonly number[], payload: Uint8Array, unknownSize = false) =>
    concatBytes(
      new Uint8Array(id),
      unknownSize
        ? new Uint8Array([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
        : vint(payload.byteLength),
      payload,
    );
  const uint = (n: number) =>
    n <= 0xff
      ? new Uint8Array([n])
      : n <= 0xffff
        ? new Uint8Array([(n >> 8) & 0xff, n & 0xff])
        : new Uint8Array([(n >> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
  const flt = (n: number) => {
    const b = new Uint8Array(o.float32Duration ? 4 : 8);
    const dv = new DataView(b.buffer);
    if (o.float32Duration) dv.setFloat32(0, n, false);
    else dv.setFloat64(0, n, false);
    return b;
  };

  const videoTrack = el(
    [0xae],
    concatBytes(
      el([0x83], uint(1)),
      el([0x86], enc(videoCodec)),
      el([0xe0], concatBytes(el([0xb0], uint(width)), el([0xba], uint(height)))),
    ),
  );
  const tracksPayload = hasAudio
    ? concatBytes(
        videoTrack,
        el([0xae], concatBytes(el([0x83], uint(2)), el([0x86], enc(audioCodec)))),
      )
    : videoTrack;
  const info = el(
    [0x15, 0x49, 0xa9, 0x66],
    o.float32Duration
      ? el([0x44, 0x89], flt(durationSeconds * 1000))
      : concatBytes(
          el([0x2a, 0xd7, 0xb1], uint(1_000_000)),
          el([0x44, 0x89], flt(durationSeconds * 1000)),
        ),
  );
  return concatBytes(
    el([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array([0x42, 0x86, 0x81, 0x01])),
    el(
      [0x18, 0x53, 0x80, 0x67],
      concatBytes(info, el([0x16, 0x54, 0xae, 0x6b], tracksPayload)),
      Boolean(o.unknownSegmentSize),
    ),
  );
}

export const createHttpError = (statusCode: number, msg: string) =>
  Object.assign(new Error(msg), { statusCode });

type Rec = Readonly<Record<string, unknown>>;
type Asset =
  | { type: "binary"; data: Uint8Array; mediaType: string }
  | { type: "url"; url: string; mediaType: string };
type StatusRes =
  | {
      status: "pending";
      warnings?: readonly unknown[];
      providerMetadata?: Readonly<Record<string, unknown>>;
    }
  | {
      status: "completed";
      videos: readonly Asset[];
      warnings?: readonly unknown[];
      providerMetadata?: Readonly<Record<string, unknown>>;
    }
  | {
      status: "error";
      error: string;
      warnings?: readonly unknown[];
      providerMetadata?: Readonly<Record<string, unknown>>;
    };
type StatusStep = StatusRes | ((call: Rec, idx: number) => Promise<StatusRes>);
const mkResp = (modelId: string) => ({ timestamp: new Date(), modelId, headers: {} });
const DEF_VID: readonly Asset[] = [{ type: "binary", data: MP4_BYTES, mediaType: "video/mp4" }];

export function createAsyncVideoModel(
  o: Partial<{
    modelId: string;
    provider: string;
    specificationVersion: "v4" | "v3";
    maxVideosPerCall: VideoModelLike["maxVideosPerCall"];
    handleWebhookOption: boolean;
    jobId: string;
    webhookSigningSecret: string;
    statuses: readonly StatusStep[];
    repeatLastStatus: boolean;
    hasCancel: boolean;
    onStart: (call: Rec) => void | Promise<void>;
    onCancel: (call: Rec) => void | Promise<void>;
  }> = {},
) {
  const modelId = o.modelId ?? "test/video-async";
  const statuses: readonly StatusStep[] = o.statuses ?? [{ status: "completed", videos: DEF_VID }];
  const [startCalls, statusCalls, cancelCalls]: [Rec[], Rec[], Rec[]] = [[], [], []];
  const asyncJob = {
    ...(o.jobId !== undefined && { jobId: o.jobId }),
    ...(o.webhookSigningSecret !== undefined && { webhookSigningSecret: o.webhookSigningSecret }),
  };
  const model: VideoModelLike = {
    specificationVersion: o.specificationVersion ?? "v4",
    provider: o.provider ?? "test-provider",
    modelId,
    maxVideosPerCall: o.maxVideosPerCall,
    ...(o.handleWebhookOption && { handleWebhookOption: async () => undefined }),
    async doStart(call) {
      startCalls.push(call);
      await o.onStart?.(call);
      return {
        operation: { id: "op_1" },
        warnings: [],
        response: mkResp(modelId),
        ...(Object.keys(asyncJob).length > 0 && { providerMetadata: { gateway: { asyncJob } } }),
      };
    },
    async doStatus(call) {
      const idx = statusCalls.length;
      statusCalls.push(call);
      const si =
        idx < statuses.length ? idx : (o.repeatLastStatus ?? true) ? statuses.length - 1 : -1;
      if (si < 0) throw new Error(`Unexpected doStatus #${idx + 1}`);
      const step = statuses[si];
      const res = typeof step === "function" ? await step(call, idx) : step;
      return {
        ...res,
        warnings: [...(res.warnings ?? [])],
        ...(res.status === "completed" && { response: mkResp(modelId) }),
      };
    },
    ...((o.hasCancel || o.onCancel) && {
      async doCancel(call) {
        cancelCalls.push(call);
        await o.onCancel?.(call);
      },
    }),
  };
  return { model, startCalls, statusCalls, cancelCalls };
}

export function createSyncVideoModel(
  o: Partial<{
    modelId: string;
    provider: string;
    videos: readonly Asset[];
    providerMetadata: Readonly<Record<string, unknown>>;
    onGenerate: (c: Rec) => void | Promise<void>;
  }> = {},
) {
  const modelId = o.modelId ?? "test/video-sync";
  const generateCalls: Rec[] = [];
  const model: VideoModelLike = {
    specificationVersion: "v4",
    provider: o.provider ?? "test-provider",
    modelId,
    async doGenerate(call) {
      generateCalls.push(call);
      await o.onGenerate?.(call);
      return {
        videos: o.videos ?? DEF_VID,
        warnings: [],
        response: mkResp(modelId),
        ...(o.providerMetadata !== undefined && { providerMetadata: o.providerMetadata }),
      };
    },
  };
  return { model, generateCalls };
}

export function createImageModel(
  o: Partial<{
    modelId: string;
    provider: string;
    specificationVersion: "v4" | "v3";
    maxImagesPerCall: ImageModelLike["maxImagesPerCall"];
    images: readonly (Uint8Array | string)[];
    warnings: readonly unknown[];
    providerMetadata: Readonly<Record<string, unknown>>;
    onGenerate: (call: Rec) => void | Promise<void>;
  }> = {},
) {
  const modelId = o.modelId ?? "test/image-gen";
  const generateCalls: Rec[] = [];
  const model: ImageModelLike = {
    specificationVersion: o.specificationVersion ?? "v4",
    provider: o.provider ?? "test-provider",
    modelId,
    maxImagesPerCall: o.maxImagesPerCall ?? 4,
    async doGenerate(call) {
      generateCalls.push(call);
      await o.onGenerate?.(call);
      const count = typeof call.n === "number" && call.n > 0 ? call.n : 1;
      const images =
        o.images ?? Array.from({ length: count }, () => createPngWithDimensions(1280, 720));
      return {
        images: [...images],
        warnings: [...(o.warnings ?? [])],
        response: mkResp(modelId),
        ...(o.providerMetadata !== undefined && { providerMetadata: o.providerMetadata }),
      };
    },
  };
  return { model, generateCalls };
}

export interface FakeSandbox extends Pick<
  SandboxSession,
  "readFile" | "readBinaryFile" | "writeBinaryFile" | "run" | "removePath"
> {
  readonly spawn?: SandboxSession["spawn"];
  readonly files: Map<string, Uint8Array>;
  readonly commands: string[];
}

export function createFakeSandbox(
  initial?: Readonly<Record<string, Uint8Array>>,
  opts?: {
    readonly onRun?: (
      command: string,
      files: Map<string, Uint8Array>,
    ) => SandboxCommandResult | Promise<SandboxCommandResult>;
    readonly onSpawn?: (
      command: string,
      files: Map<string, Uint8Array>,
      signal?: AbortSignal,
    ) => SandboxProcess | Promise<SandboxProcess>;
  },
): FakeSandbox {
  const files = new Map(Object.entries(initial ?? {}).map(([k, v]) => [k, Uint8Array.from(v)]));
  const commands: string[] = [];
  return {
    files,
    commands,
    ...(opts?.onSpawn && {
      spawn: async ({ command, signal }) => {
        signal?.throwIfAborted();
        commands.push(command);
        return await opts.onSpawn!(command, files, signal);
      },
    }),
    run: async ({ command, signal }) => {
      signal?.throwIfAborted();
      commands.push(command);
      if (opts?.onRun) return await opts.onRun(command, files);
      return { exitCode: 127, stdout: "", stderr: "command not found" };
    },
    removePath: async ({ path, recursive, signal }) => {
      signal?.throwIfAborted();
      files.delete(path);
      if (recursive) {
        const prefix = `${path.replace(/\/+$/, "")}/`;
        for (const k of files.keys()) {
          if (k.startsWith(prefix)) files.delete(k);
        }
      }
    },
    readFile: async ({ path, signal }) => {
      signal?.throwIfAborted();
      const data = files.get(path);
      if (!data) return null;
      const copy = Uint8Array.from(data);
      let off = 0;
      const chunk = 64 * 1024;
      return new ReadableStream<Uint8Array>({
        pull(c) {
          if (off >= copy.byteLength) return c.close();
          c.enqueue(copy.subarray(off, Math.min(off + chunk, copy.byteLength)));
          off += chunk;
        },
      });
    },
    readBinaryFile: async ({ path, signal }) => (
      signal?.throwIfAborted(),
      files.has(path) ? Uint8Array.from(files.get(path)!) : null
    ),
    writeBinaryFile: async ({ path, content, signal }) =>
      void (signal?.throwIfAborted(), files.set(path, Uint8Array.from(content))),
  };
}

export function createFakeStepContext(
  o: Partial<{
    sessionId: string;
    callId: string;
    toolName: string;
    signal: AbortSignal;
    sandbox: FakeSandbox;
    getSandbox: () => Promise<FakeSandbox>;
  }> = {},
): WorkflowStepToolContext {
  return {
    abortSignal: o.signal ?? new AbortController().signal,
    callId: o.callId ?? "call-1",
    toolName: o.toolName ?? "video__generate",
    session: { id: o.sessionId ?? "session-1" },
    getSandbox:
      o.getSandbox ??
      (o.sandbox ? async () => o.sandbox! : () => Promise.reject(new Error("No sandbox."))),
  } as never;
}

export function createFakeApprovalContext(
  toolInput: GenerateVideoToolInput,
): ApprovalContext<GenerateVideoToolInput> {
  const p = { authenticator: "a", principalType: "user", principalId: "u1", attributes: {} };
  return {
    abortSignal: new AbortController().signal,
    callId: "call-1",
    toolName: "video__generate",
    toolInput,
    session: { id: "s1", auth: { current: p, initiator: p }, turn: { id: "t1", index: 1 } },
  } as never;
}

export function buildSettledCallView(
  callId: string,
  name: string,
  outcome: "completed" | "failed",
  output?: JsonValue,
  sessionId = "s1",
) {
  const base = {
    sessionId,
    timestamp: "2026-11-26T00:00:00.000Z",
    meta: { position: { line: 0, index: 0 }, at: "2026-11-26T00:00:00.000Z" },
  };
  const req = {
    ...base,
    type: "call.requested" as const,
    position: { seq: 1 },
    data: { callId, capability: { kind: "tool" as const, name }, owner: { turnId: "t1" } },
  };
  const settled = {
    ...base,
    meta: { position: { line: 0, index: 1 }, at: "2026-11-26T00:00:00.000Z" },
    type: "call.settled" as const,
    position: { seq: 2 },
    data: { callId, outcome, ...(output !== undefined && { output }) },
  };
  return { view: foldEvents(emptySessionView(), [req, settled]), settled };
}

export type SlackSettledCtx = Parameters<
  NonNullable<NonNullable<ReturnType<typeof slackVideoRenderer>["events"]>["call.settled"]>
>[1];

export function createFakeSlackCtx(
  view: ReturnType<typeof emptySessionView>,
  state: Record<string, unknown>,
  slack: Record<string, unknown>,
): SlackSettledCtx {
  const raw: object = { view, channel: { state, slack } };
  return raw as SlackSettledCtx;
}

const ENV_KEYS =
  "VERCEL_BLOB_API_URL EVE_VIDEO_BLOB_STORE_ID EVE_VIDEO_BLOB_READ_WRITE_TOKEN BLOB_STORE_ID BLOB_READ_WRITE_TOKEN VERCEL VERCEL_OIDC_TOKEN EVE_DEV".split(
    " ",
  );

export function clearStorageEnv(overrides?: Readonly<Record<string, string | undefined>>): void {
  for (const k of ENV_KEYS) delete process.env[k];
  for (const [k, v] of Object.entries(overrides ?? {})) if (v !== undefined) process.env[k] = v;
}

export async function withCleanStorageEnv<T>(
  fn: () => Promise<T> | T,
  overrides?: Readonly<Record<string, string | undefined>>,
): Promise<T> {
  const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
  clearStorageEnv(overrides);
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}
