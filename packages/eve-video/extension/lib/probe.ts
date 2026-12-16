export interface VideoContainerMetadata {
  readonly width?: number;
  readonly height?: number;
  readonly durationSeconds?: number;
  readonly hasAudio?: boolean;
  readonly videoCodec?: string;
  readonly audioCodec?: string;
}

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

type MutableVideoMeta = {
  width?: number;
  height?: number;
  durationSeconds?: number;
  hasAudio?: boolean;
  videoCodec?: string;
  audioCodec?: string;
};

const MAX_STEPS = 4096;
const ISO_TOP = new Set("ftyp moov mdat free skip wide pdin styp sidx moof".split(" "));
const JPEG_SOF = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

export function probeVideoMetadata(bytes: Uint8Array): VideoContainerMetadata {
  try {
    if (bytes.byteLength < 8) return {};
    const out =
      bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3
        ? probeEbmlVideo(bytes)
        : probeIsoBmffVideo(bytes);
    if (out.durationSeconds !== undefined) {
      return { ...out, durationSeconds: Math.round(out.durationSeconds * 1000) / 1000 };
    }
    return out;
  } catch {
    return {};
  }
}

export function probeImageDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  try {
    const len = bytes.byteLength;
    if (len < 10) return undefined;
    const v = new DataView(bytes.buffer, bytes.byteOffset, len);
    if (len >= 24 && ascii(bytes, 0, 8) === "\x89PNG\r\n\x1a\n" && ascii(bytes, 12, 4) === "IHDR") {
      return validDims(v.getUint32(16, false), v.getUint32(20, false));
    }
    const sig6 = ascii(bytes, 0, 6);
    if (sig6 === "GIF87a" || sig6 === "GIF89a") {
      return validDims(v.getUint16(6, true), v.getUint16(8, true));
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return probeJpeg(bytes, v);
    if (len >= 25 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
      return probeWebp(bytes, v);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

const validDims = (width: number, height: number): ImageDimensions | undefined =>
  Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
    ? { width, height }
    : undefined;

const ascii = (b: Uint8Array, off: number, len: number): string =>
  off < 0 || len < 0 || off + len > b.byteLength
    ? ""
    : Buffer.from(b.buffer, b.byteOffset + off, len).toString("latin1");

const isFourCC = (s: string): boolean => s.length === 4 && /^[\x20-\x7e]{4}$/.test(s);

interface Span {
  readonly s: number;
  readonly e: number;
  readonly next: number;
}
interface IsoBox extends Span {
  readonly type: string;
}
interface EbmlEl extends Span {
  readonly id: number;
}

function readIso(b: Uint8Array, v: DataView, off: number, limit: number): IsoBox | undefined {
  if (off < 0 || off + 8 > limit) return undefined;
  const s32 = v.getUint32(off, false);
  const type = ascii(b, off + 4, 4);
  if (!isFourCC(type)) return undefined;
  let hdr = 8;
  let size = s32;
  if (s32 === 1) {
    if (off + 16 > limit) return undefined;
    const s64 = v.getBigUint64(off + 8, false);
    if (s64 < 16n) return undefined;
    hdr = 16;
    size = s64 > BigInt(limit - off) ? limit - off : Number(s64);
  } else if (s32 === 0) {
    size = limit - off;
  } else if (s32 < 8) {
    return undefined;
  }
  if (type === "uuid" && size < (hdr += 16)) return undefined;
  const [s, e] = [off + hdr, Math.min(off + size, limit)];
  if (s > e) return undefined;
  return { type, s, e, next: off + size > off ? off + size : limit };
}

function walkIso(
  b: Uint8Array,
  v: DataView,
  start: number,
  end: number,
  fn: (box: IsoBox) => boolean | void,
): void {
  for (let cur = start, step = 0; step < MAX_STEPS && cur + 8 <= end; step += 1) {
    const box = readIso(b, v, cur, end);
    if (!box || fn(box) === true || box.next <= cur) break;
    cur = box.next;
  }
}

function findIso(
  b: Uint8Array,
  v: DataView,
  start: number,
  end: number,
  type: string,
): IsoBox | undefined {
  let found: IsoBox | undefined;
  walkIso(b, v, start, end, (box) => (box.type === type ? ((found = box), true) : undefined));
  return found;
}

function parseFullBoxDuration(
  b: Uint8Array,
  v: DataView,
  s: number,
  e: number,
): number | undefined {
  if (s + 4 > e) return undefined;
  if (b[s] === 0 && s + 20 <= e) {
    const [ts, dur] = [v.getUint32(s + 12, false), v.getUint32(s + 16, false)];
    return ts > 0 && dur > 0 && dur !== 0xffffffff ? dur / ts : undefined;
  }
  if (b[s] === 1 && s + 32 <= e) {
    const [ts, dur] = [v.getUint32(s + 20, false), v.getBigUint64(s + 24, false)];
    if (ts > 0 && dur > 0n && dur !== 0xffffffffffffffffn) {
      const secs = Number(dur) / ts;
      return Number.isFinite(secs) && secs > 0 ? secs : undefined;
    }
  }
  return undefined;
}

function recordTrack(
  out: MutableVideoMeta,
  kind: "video" | "audio",
  codec: string | undefined,
  w?: number,
  h?: number,
): void {
  if (kind === "video") {
    out.hasAudio ??= false;
    if (out.width === undefined && w && h) [out.width, out.height] = [w, h];
    if (codec) out.videoCodec ??= codec;
  } else {
    out.hasAudio = true;
    if (codec) out.audioCodec ??= codec;
  }
}

function probeIsoBmffVideo(b: Uint8Array): VideoContainerMetadata {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const first = readIso(b, v, 0, b.byteLength);
  if (!first || !ISO_TOP.has(first.type)) return {};
  const moov = findIso(b, v, 0, b.byteLength, "moov");
  if (!moov) return {};

  const out: MutableVideoMeta = {};
  let fallbackDur: number | undefined;

  walkIso(b, v, moov.s, moov.e, (child) => {
    if (child.type === "mvhd" && out.durationSeconds === undefined) {
      out.durationSeconds = parseFullBoxDuration(b, v, child.s, child.e);
      return;
    }
    if (child.type !== "trak") return;
    let [tkW, tkH, stW, stH, rotated] = [0, 0, 0, 0, false];
    const tkhd = findIso(b, v, child.s, child.e, "tkhd");
    if (tkhd && tkhd.s + 4 <= tkhd.e) {
      const ver = b[tkhd.s];
      const [mOff, min] = ver === 0 ? [40, 84] : ver === 1 ? [52, 96] : [-1, -1];
      if (mOff >= 0 && tkhd.s + min <= tkhd.e) {
        const m = tkhd.s + mOff;
        rotated =
          Math.abs(v.getInt32(m + 4, false)) > Math.abs(v.getInt32(m, false)) &&
          Math.abs(v.getInt32(m + 12, false)) > Math.abs(v.getInt32(m + 16, false));
        tkW = Math.round(v.getUint32(m + 36, false) / 65536);
        tkH = Math.round(v.getUint32(m + 40, false) / 65536);
      }
    }
    const mdia = findIso(b, v, child.s, child.e, "mdia");
    if (!mdia) return;
    const hdlr = findIso(b, v, mdia.s, mdia.e, "hdlr");
    const handler = hdlr && hdlr.s + 12 <= hdlr.e ? ascii(b, hdlr.s + 8, 4) : "";
    const mdhd = findIso(b, v, mdia.s, mdia.e, "mdhd");
    const trDur = mdhd ? parseFullBoxDuration(b, v, mdhd.s, mdhd.e) : undefined;
    if (trDur !== undefined && (fallbackDur === undefined || trDur > fallbackDur))
      fallbackDur = trDur;
    const minf = findIso(b, v, mdia.s, mdia.e, "minf");
    const stbl = minf ? findIso(b, v, minf.s, minf.e, "stbl") : undefined;
    const stsd = stbl ? findIso(b, v, stbl.s, stbl.e, "stsd") : undefined;
    let codec: string | undefined;
    if (stsd && stsd.s + 16 <= stsd.e && v.getUint32(stsd.s + 4, false) >= 1) {
      const [es, eSize] = [stsd.s + 8, v.getUint32(stsd.s + 8, false)];
      const fourcc = ascii(b, es + 4, 4);
      if (eSize >= 8 && isFourCC(fourcc)) {
        codec = fourcc.trim() || undefined;
        if (es + 36 <= Math.min(es + eSize, stsd.e)) {
          [stW, stH] = [v.getUint16(es + 32, false), v.getUint16(es + 34, false)];
        }
      }
    }
    let [w, h] = tkW > 0 && tkH > 0 ? [tkW, tkH] : stW > 0 && stH > 0 ? [stW, stH] : [0, 0];
    if (rotated && w > 0 && h > 0) [w, h] = [h, w];
    if (handler === "vide") recordTrack(out, "video", codec, w, h);
    else if (handler === "soun") recordTrack(out, "audio", codec);
  });

  if (out.durationSeconds === undefined && fallbackDur !== undefined) {
    out.durationSeconds = fallbackDur;
  }
  return out;
}

function readEbml(b: Uint8Array, off: number, limit: number): EbmlEl | undefined {
  if (off < 0 || off >= limit) return undefined;
  const b0 = b[off];
  const idLen = b0 & 0x80 ? 1 : b0 & 0x40 ? 2 : b0 & 0x20 ? 3 : b0 & 0x10 ? 4 : 0;
  if (!idLen || off + idLen >= limit) return undefined;
  let id = 0;
  for (let i = 0; i < idLen; i += 1) id = id * 256 + b[off + i];

  const sOff = off + idLen;
  const s0 = b[sOff];
  if (!s0) return undefined;
  let sLen = 0;
  while (sLen < 8 && !(s0 & (0x80 >> sLen))) sLen += 1;
  if (++sLen > 8 || sOff + sLen > limit) return undefined;

  const mask = (1 << (8 - sLen)) - 1;
  let allOnes = (s0 & mask) === mask;
  let size = BigInt(s0 & mask);
  for (let i = 1; i < sLen; i += 1) {
    if (b[sOff + i] !== 0xff) allOnes = false;
    size = (size << 8n) | BigInt(b[sOff + i]);
  }
  const s = sOff + sLen;
  const e = s + (allOnes || size > BigInt(limit - s) ? limit - s : Number(size));
  return { id, s, e, next: e };
}

function walkEbml(
  b: Uint8Array,
  start: number,
  end: number,
  fn: (el: EbmlEl) => boolean | void,
): void {
  for (let cur = start, step = 0; step < MAX_STEPS && cur < end; step += 1) {
    const el = readEbml(b, cur, end);
    if (!el || fn(el) === true || el.next <= cur) break;
    cur = el.next;
  }
}

function ebmlUint(b: Uint8Array, s: number, e: number): number | undefined {
  if (e < s || e - s > 8 || e > b.byteLength) return undefined;
  let val = 0n;
  for (let i = s; i < e; i += 1) val = (val << 8n) | BigInt(b[i]);
  return val <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(val) : undefined;
}

function probeEbmlVideo(b: Uint8Array): VideoContainerMetadata {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let seg: EbmlEl | undefined;
  walkEbml(b, 0, b.byteLength, (el) => (el.id === 0x18538067 ? ((seg = el), true) : undefined));
  if (!seg) return {};

  const out: MutableVideoMeta = {};
  let [seenInfo, seenTracks] = [false, false];

  walkEbml(b, seg.s, seg.e, (child) => {
    if (child.id === 0x1549a966) {
      seenInfo = true;
      let scale = 1_000_000;
      let rawDur: number | undefined;
      walkEbml(b, child.s, child.e, (el) => {
        if (el.id === 0x2ad7b1) scale = ebmlUint(b, el.s, el.e) || scale;
        else if (el.id === 0x4489) {
          const fl = el.e - el.s;
          const d =
            fl === 0
              ? 0
              : fl === 4 && el.s + 4 <= v.byteLength
                ? v.getFloat32(el.s, false)
                : fl === 8 && el.s + 8 <= v.byteLength
                  ? v.getFloat64(el.s, false)
                  : undefined;
          if (d !== undefined && Number.isFinite(d) && d > 0) rawDur = d;
        }
      });
      const secs = rawDur !== undefined ? (rawDur * scale) / 1_000_000_000 : NaN;
      if (Number.isFinite(secs) && secs > 0) out.durationSeconds = secs;
    } else if (child.id === 0x1654ae6b) {
      seenTracks = true;
      walkEbml(b, child.s, child.e, (entry) => {
        if (entry.id !== 0xae) return;
        let [trackType, codecId, pw, ph]: [number?, string?, number?, number?] = [];
        walkEbml(b, entry.s, entry.e, (f) => {
          if (f.id === 0x83) trackType = ebmlUint(b, f.s, f.e);
          else if (f.id === 0x86) {
            let te = f.e;
            while (te > f.s && b[te - 1] === 0) te -= 1;
            codecId = new TextDecoder("utf-8").decode(b.subarray(f.s, te)).trim() || undefined;
          } else if (f.id === 0xe0) {
            walkEbml(b, f.s, f.e, (vf) => {
              if (vf.id === 0xb0) pw = ebmlUint(b, vf.s, vf.e);
              else if (vf.id === 0xba) ph = ebmlUint(b, vf.s, vf.e);
            });
          }
        });
        if (trackType === 1) recordTrack(out, "video", codecId, pw, ph);
        else if (trackType === 2) recordTrack(out, "audio", codecId);
      });
    } else if (child.id === 0x1f43b675 && seenInfo && seenTracks) {
      return true;
    }
  });
  return out;
}

function probeJpeg(b: Uint8Array, v: DataView): ImageDimensions | undefined {
  for (let off = 2, step = 0; step < MAX_STEPS && off < b.byteLength; step += 1) {
    if (b[off] !== 0xff) return undefined;
    while (off < b.byteLength && b[off] === 0xff) off += 1;
    if (off >= b.byteLength) return undefined;
    const m = b[off++];
    if (m === 0x00 || m === 0xd9 || m === 0xda) return undefined;
    if (m === 0x01 || m === 0xd8 || (m >= 0xd0 && m <= 0xd7)) continue;
    if (off + 2 > b.byteLength) return undefined;
    const len = v.getUint16(off, false);
    if (len < 2 || off + len > b.byteLength) return undefined;
    if (JPEG_SOF.has(m)) {
      return len < 7
        ? undefined
        : validDims(v.getUint16(off + 5, false), v.getUint16(off + 3, false));
    }
    off += len;
  }
  return undefined;
}

function probeWebp(b: Uint8Array, v: DataView): ImageDimensions | undefined {
  const chunk = ascii(b, 12, 4);
  if (chunk === "VP8 " && b.byteLength >= 30) {
    if ((b[20] & 1) !== 0 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return undefined;
    return validDims(v.getUint16(26, true) & 0x3fff, v.getUint16(28, true) & 0x3fff);
  }
  if (chunk === "VP8L" && b.byteLength >= 25 && b[20] === 0x2f) {
    const bits = v.getUint32(21, true);
    return validDims((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (chunk === "VP8X" && b.byteLength >= 30) {
    return validDims(
      (b[24] | (b[25] << 8) | (b[26] << 16)) + 1,
      (b[27] | (b[28] << 8) | (b[29] << 16)) + 1,
    );
  }
  return undefined;
}
