const MAX_PATTERN_LENGTH = 4_096;
const MAX_NFA_STATES = 4_096;
const MAX_REPEAT_BOUND = 65_536;
const MAX_REGEX_DEPTH = 64;
const MAX_REGEX_STEPS = 5_000_000;

const OP_SPLIT = 0;
const OP_MATCH = 1;
const OP_ANCHOR = 2;
const OP_LOOK = 3;
const OP_ACCEPT = 4;
const OP_REPEAT = 5;

const LOOK_MODES: Readonly<Record<string, number>> = { "(?=": 0, "(?!": 1, "(?<=": 2, "(?<!": 3 };
const ATOM_RE =
  /\[(?:\\[\s\S]|[^\]\\])*\]|\\(?:[pP]\{[^}]*\}|u\{[^}]*\}|u[dD][89abAB]..(?:\\u[dD][c-fC-F]..)?|u.{4}|x..|c.|[\s\S])|\(\?(?:<[=!]|<[^>]*>|[ims-]*:|[=!:])|[\s\S]/uy;
const QUANT_RE = /(?:([*+?])|\{(\d+)(?:(,)(\d*))?\})\??/uy;

const BAIL_ERR = Symbol();

type CharPred = (cp: number) => boolean;
type LookSpec = readonly [id: number, sub: NfaProgram];
type RepeatSpec = readonly [pred: CharPred, max: number];
type NfaState = [op: number, out1: number, arg: number, aux?: CharPred | LookSpec | RepeatSpec];
type NfaProgram = readonly [start: number, startAnchored: boolean, states: readonly NfaState[]];
type Frag = readonly [entry: number, exits: readonly number[], anchored: boolean];
type RepQueue = { buf: number[]; head: number };

export type CompiledRegex = readonly [program: NfaProgram, hasLook: boolean];
export type CompileRegexResult = CompiledRegex | "invalid" | "limit" | "unsupported";
export type RegexBudget = [steps: number];

const EMPTY_FRAG: Frag = [-1, [], false];

const isLineTerm = (cp: number): boolean =>
  cp === 0x0a || cp === 0x0d || cp === 0x2028 || cp === 0x2029;

const isWord = (cp: number): boolean =>
  (cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122) || cp === 95;

const isWordI = (cp: number): boolean => isWord(cp) || cp === 0x017f || cp === 0x212a;

const DOT_PRED: CharPred = (cp) => !isLineTerm(cp);
const DOT_ALL_PRED: CharPred = () => true;

export function compileBoundedRegex(source: unknown): CompileRegexResult {
  if (typeof source !== "string") return "invalid";
  if (source.length > MAX_PATTERN_LENGTH) return "limit";
  try {
    new RegExp(source, "u");
  } catch {
    return "invalid";
  }

  const len = source.length;
  const predCache = new Map<string, CharPred>();
  const lookSpecs = new Map<string, readonly [spec: LookSpec, endPos: number]>();
  let bail: "limit" | "unsupported" = "limit";
  let totalStates = 0;
  let lookCount = 0;
  let pos = 0;

  const singleCharPred = (atom: string, ignoreCase: boolean): CharPred => {
    const key = (ignoreCase ? "i" : "u") + atom;
    let fn = predCache.get(key);
    if (fn === undefined) {
      const re = new RegExp(`^${atom}$`, ignoreCase ? "iu" : "u");
      fn = (cp) => re.test(String.fromCodePoint(cp));
      predCache.set(key, fn);
    }
    return fn;
  };

  const compileSub = (flags: number, depth: number): NfaProgram => {
    const states: NfaState[] = [];
    const emit = (op: number, o1: number, arg: number, aux?: CharPred | LookSpec): number => {
      if ((totalStates += 1) > MAX_NFA_STATES) throw BAIL_ERR;
      return states.push([op, o1, arg, aux]) - 1;
    };
    const patch = (exits: readonly number[], target: number): void => {
      for (const ref of exits) states[ref >> 1]![1 + (ref & 1)] = target;
    };
    const single = (op: number, arg: number, aux?: CharPred | LookSpec): Frag => {
      const idx = emit(op, -1, arg, aux);
      return [idx, [idx * 2], op === OP_ANCHOR && arg === 0];
    };
    const concat = (a: Frag, b: Frag): Frag => {
      if (a[0] === -1) return b;
      if (b[0] === -1) return a;
      patch(a[1], b[0]);
      return [a[0], b[1], a[2]];
    };

    const parseAlt = (curFlags: number, curDepth: number): Frag => {
      if (curDepth > MAX_REGEX_DEPTH) throw BAIL_ERR;
      let acc = parseSeq(curFlags, curDepth);
      if (pos >= len || source[pos] !== "|") return acc;
      const exits = acc[0] === -1 ? [] : [...acc[1]];
      while (pos < len && source[pos] === "|") {
        pos += 1;
        const right = parseSeq(curFlags, curDepth);
        const s = emit(OP_SPLIT, acc[0], right[0]);
        if (acc[0] === -1) exits.push(s * 2);
        if (right[0] === -1) exits.push(s * 2 + 1);
        else exits.push(...right[1]);
        acc = [s, exits, acc[2] && right[2]];
      }
      return acc;
    };

    const parseSeq = (curFlags: number, curDepth: number): Frag => {
      let acc = EMPTY_FRAG;
      while (pos < len && source[pos] !== ")" && source[pos] !== "|") {
        const atomStart = pos;
        let atom = parseAtom(curFlags, curDepth);
        QUANT_RE.lastIndex = pos;
        const qm = QUANT_RE.exec(source);
        if (qm !== null) {
          pos = QUANT_RE.lastIndex;
          const [, simple, lo, comma, hi] = qm;
          const min = simple ? (simple === "+" ? 1 : 0) : +lo!;
          const max = simple
            ? simple === "?"
              ? 1
              : Infinity
            : comma
              ? hi
                ? +hi
                : Infinity
              : min;
          if (max === 0 || atom[0] === -1) {
            atom = EMPTY_FRAG;
          } else if (
            (min > 1 || (max > 1 && max < Infinity)) &&
            atom[1].length === 1 &&
            atom[1][0] === atom[0] * 2 &&
            states[atom[0]]![0] === OP_MATCH
          ) {
            if (min > MAX_REPEAT_BOUND || (hi && max > MAX_REPEAT_BOUND)) {
              throw BAIL_ERR;
            }
            const idx = atom[0];
            states[idx] = [OP_REPEAT, -1, min, [states[idx]![3] as CharPred, max]];
          } else {
            if (min > MAX_NFA_STATES || (hi && max > MAX_NFA_STATES)) {
              throw BAIL_ERR;
            }
            let used = false;
            const nextCopy = (): Frag => {
              if (!used) {
                used = true;
                return atom;
              }
              const saved = pos;
              pos = atomStart;
              const copy = parseAtom(curFlags, curDepth);
              pos = saved;
              return copy;
            };
            let cur = EMPTY_FRAG;
            const req = max === Infinity ? (min > 0 ? min - 1 : 0) : min;
            for (let i = 0; i < req; i += 1) cur = concat(cur, nextCopy());
            if (max === Infinity) {
              const last = nextCopy();
              const s = emit(OP_SPLIT, last[0], -1);
              patch(last[1], s);
              atom = concat(cur, [min === 0 ? s : last[0], [s * 2 + 1], min > 0 && last[2]]);
            } else {
              const skips: number[] = [];
              for (let i = min; i < max; i += 1) {
                const copy = nextCopy();
                const s = emit(OP_SPLIT, copy[0], -1);
                skips.push(s * 2 + 1);
                cur = concat(cur, [s, copy[1], false]);
              }
              skips.push(...cur[1]);
              atom = [cur[0], skips, cur[2]];
            }
          }
        }
        acc = concat(acc, atom);
      }
      return acc;
    };

    const parseAtom = (curFlags: number, curDepth: number): Frag => {
      const ignoreCase = (curFlags & 1) !== 0;
      ATOM_RE.lastIndex = pos;
      const tok = ATOM_RE.exec(source)![0];
      pos = ATOM_RE.lastIndex;
      const first = tok[0]!;
      if (tok === "^" || tok === "$") {
        return single(OP_ANCHOR, ((curFlags & 2) !== 0 ? 2 : 0) + (tok === "$" ? 1 : 0));
      }
      if (tok === ".") return single(OP_MATCH, 0, (curFlags & 4) !== 0 ? DOT_ALL_PRED : DOT_PRED);
      if (first === "[") return single(OP_MATCH, 0, singleCharPred(tok, ignoreCase));
      if (first === "(") {
        let nextFlags = curFlags;
        const lookMode = LOOK_MODES[tok] ?? -1;
        if (tok.length > 3 && tok.endsWith(":")) {
          const bit = (f: string) => (f === "i" ? 1 : f === "m" ? 2 : 4);
          const [add, rem = ""] = tok.slice(2, -1).split("-");
          for (const f of add!) nextFlags |= bit(f);
          for (const f of rem) nextFlags &= ~bit(f);
        }
        if (lookMode !== -1) {
          const lookKey = `${pos}:${nextFlags}`;
          let cached = lookSpecs.get(lookKey);
          if (cached === undefined) {
            const id = lookCount;
            lookCount += 1;
            const sub = compileSub(nextFlags, curDepth + 1);
            pos += 1;
            cached = [[id, sub], pos];
            lookSpecs.set(lookKey, cached);
          } else {
            pos = cached[1];
          }
          return single(OP_LOOK, lookMode, cached[0]);
        }
        const body = parseAlt(nextFlags, curDepth + 1);
        pos += 1;
        return body;
      }
      if (first === "\\") {
        const esc = tok[1]!;
        if (esc === "b" || esc === "B") {
          return single(OP_ANCHOR, (ignoreCase ? 6 : 4) + (esc === "B" ? 1 : 0));
        }
        if (esc === "k" || (esc >= "1" && esc <= "9")) {
          bail = "unsupported";
          throw BAIL_ERR;
        }
        return single(OP_MATCH, 0, singleCharPred(tok, ignoreCase));
      }
      const cp = tok.codePointAt(0)!;
      return single(
        OP_MATCH,
        0,
        ignoreCase ? singleCharPred(`\\u{${cp.toString(16)}}`, true) : (c) => c === cp,
      );
    };

    const frag = parseAlt(flags, depth);
    const accept = emit(OP_ACCEPT, -1, -1);
    if (frag[0] === -1) return [accept, false, states];
    patch(frag[1], accept);
    return [frag[0], frag[2], states];
  };

  try {
    return [compileSub(0, 0), lookCount > 0];
  } catch (error) {
    if (error === BAIL_ERR) return bail;
    throw error;
  }
}

export function testBoundedRegex(
  compiled: CompiledRegex,
  value: string,
  budget: RegexBudget,
): boolean | undefined {
  const [rootProgram, hasLook] = compiled;
  const lookCache = hasLook
    ? new Map<number, Uint32Array | readonly [number, boolean]>()
    : undefined;
  const len = value.length;

  const isPairAt = (p: number): boolean =>
    (value.charCodeAt(p - 1) & 0xfc00) === 0xd800 && (value.charCodeAt(p) & 0xfc00) === 0xdc00;

  const matchesAnchor = (anchor: number, pos: number): boolean => {
    if (anchor < 4) {
      return (anchor & 1) === 0
        ? pos === 0 || (anchor === 2 && isLineTerm(value.charCodeAt(pos - 1)))
        : pos === len || (anchor === 3 && isLineTerm(value.charCodeAt(pos)));
    }
    const fn = anchor >= 6 ? isWordI : isWord;
    const diff = fn(value.charCodeAt(pos - 1)) !== fn(value.charCodeAt(pos));
    return (anchor & 1) === 0 ? diff : !diff;
  };

  const reverseNfa = (sub: NfaProgram): NfaProgram => {
    const [subStart, , states] = sub;
    const n = states.length;
    const preds: number[][] = Array.from({ length: n }, () => []);
    const rev: NfaState[] = states.map(([op, o1, arg, aux], i) => {
      if (op !== OP_ACCEPT && o1 >= 0) preds[o1]!.push(i);
      if (op === OP_SPLIT && arg >= 0) preds[arg]!.push(i);
      return [op, -1, op === OP_SPLIT ? -1 : arg, aux];
    });
    preds[subStart]!.push(rev.push([OP_ACCEPT, -1, -1]) - 1);
    const after = preds.map((list, i) => {
      const target = list.reduce(
        (cur, next) => (cur < 0 ? next : rev.push([OP_SPLIT, cur, next]) - 1),
        -1,
      );
      if (i < n - 1) rev[i]![1] = target;
      return target;
    });
    return [after[n - 1]!, false, rev];
  };

  const evalLook = (arg: number, aux: LookSpec, pos: number): boolean | undefined => {
    const [id, sub] = aux;
    let entry = lookCache!.get(id);
    let raw: boolean | undefined;
    if (!(entry instanceof Uint32Array)) {
      if (arg < 2 && entry === undefined) {
        raw = execNfa(sub, pos, len, true);
        if (raw === undefined) return undefined;
        lookCache!.set(id, [pos, raw]);
      } else if (entry?.[0] === pos) {
        raw = entry[1];
      } else {
        const accepts: number[] = [];
        const ok =
          arg >= 2
            ? execNfa(sub, 0, len, sub[1], accepts)
            : execNfa(reverseNfa(sub), len, 0, false, accepts, -1);
        if (ok === undefined) return undefined;
        const max = accepts.length > 0 ? Math.max(accepts[0]!, accepts[accepts.length - 1]!) : -1;
        entry = new Uint32Array(max < 0 ? 0 : (max + 32) >>> 5);
        for (const p of accepts) entry[p >>> 5]! |= 1 << (p & 31);
        lookCache!.set(id, entry);
      }
    }
    raw ??= ((entry as Uint32Array)[pos >>> 5]! & (1 << (pos & 31))) !== 0;
    return (arg & 1) === 1 ? !raw : raw;
  };

  const execNfa = (
    program: NfaProgram,
    startPos: number,
    endPos: number,
    anchoredStart: boolean,
    accepts?: number[],
    dir = 1,
  ): boolean | undefined => {
    const [start, , states] = program;
    if (start < 0) return accepts !== undefined;
    const seen = new Int32Array(states.length);
    const work: number[] = [];
    const repExits: number[] = [];
    let repQueues: (RepQueue | undefined)[] | undefined;
    let cur: number[] = [];
    let next: number[] = [];
    let gen = 0;
    let stepCount = 0;
    let hasAccept = false;

    const addState = (entry: number, pos: number, target: number[] | undefined): boolean => {
      work.length = 0;
      work.push(entry);
      while (work.length > 0) {
        const idx = work.pop()!;
        if (idx < 0 || seen[idx] === gen) continue;
        seen[idx] = gen;
        if ((budget[0] += 1) > MAX_REGEX_STEPS) return false;
        const [op, o1, arg, aux] = states[idx]!;
        if (op === OP_SPLIT) {
          work.push(arg, o1);
        } else if (op === OP_ANCHOR) {
          if (matchesAnchor(arg, pos)) work.push(o1);
        } else if (op === OP_LOOK) {
          const ok = evalLook(arg, aux as LookSpec, pos);
          if (ok === undefined) return false;
          if (ok) work.push(o1);
        } else if (op === OP_ACCEPT) {
          hasAccept = true;
        } else if (op === OP_REPEAT) {
          if (arg === 0) work.push(o1);
          if (target !== undefined) {
            repQueues ??= [];
            let q = repQueues[idx];
            if (q === undefined) {
              q = { buf: [], head: 0 };
              repQueues[idx] = q;
            }
            if (q.head === q.buf.length) {
              q.buf.push(stepCount);
              target.push(idx);
            } else if ((aux as RepeatSpec)[1] !== Infinity) {
              q.buf.push(stepCount);
            }
          }
        } else if (target !== undefined) {
          target.push(idx);
        }
      }
      return true;
    };

    const recordAccept = (p: number): boolean => {
      if (accepts === undefined) return true;
      accepts.push(p);
      return false;
    };

    gen += 1;
    if (!addState(start, startPos, cur)) return undefined;

    for (let pos = startPos; ;) {
      if (hasAccept && recordAccept(pos)) return true;
      if (
        (dir > 0 ? pos >= endPos : pos <= endPos) ||
        (cur.length === 0 && anchoredStart) ||
        isPairAt(pos)
      ) {
        return accepts !== undefined;
      }
      const step = isPairAt(pos + dir) ? 2 : 1;
      const nextPos = pos + dir * step;
      const cp = value.codePointAt(dir > 0 ? pos : nextPos)!;
      if (!anchoredStart && step === 2) {
        const mid = (pos + nextPos) >> 1;
        hasAccept = false;
        gen += 1;
        if (!addState(start, mid, undefined)) return undefined;
        if (hasAccept && recordAccept(mid)) return true;
      }
      hasAccept = false;
      next.length = 0;
      repExits.length = 0;
      const nextStep = stepCount + 1;
      if (repQueues !== undefined) {
        for (let i = 0; i < cur.length; i += 1) {
          const idx = cur[i]!;
          const st = states[idx]!;
          if (st[0] !== OP_REPEAT) continue;
          if ((budget[0] += 1) > MAX_REGEX_STEPS) return undefined;
          const q = repQueues[idx]!;
          const [pred, max] = st[3] as RepeatSpec;
          if (!pred(cp)) {
            q.buf.length = 0;
            q.head = 0;
            continue;
          }
          const maxCount = nextStep - q.buf[q.head]!;
          if (maxCount >= st[2]) repExits.push(st[1]);
          if (maxCount === max) q.head += 1;
          if (q.head < q.buf.length) {
            if (q.head >= 1024 && q.head * 2 >= q.buf.length) {
              q.buf = q.buf.slice(q.head);
              q.head = 0;
            }
            next.push(idx);
          } else {
            q.buf.length = 0;
            q.head = 0;
          }
        }
      }
      stepCount = nextStep;
      gen += 1;
      for (let i = 0; i < repExits.length; i += 1) {
        if (!addState(repExits[i]!, nextPos, next)) return undefined;
      }
      for (let i = 0; i < cur.length; i += 1) {
        const st = states[cur[i]!]!;
        if (st[0] === OP_MATCH && (st[3] as CharPred)(cp) && !addState(st[1], nextPos, next)) {
          return undefined;
        }
      }
      if (!anchoredStart && !addState(start, nextPos, next)) return undefined;
      const swap = cur;
      cur = next;
      next = swap;
      pos = nextPos;
    }
  };

  return execNfa(rootProgram, 0, len, rootProgram[1]);
}
