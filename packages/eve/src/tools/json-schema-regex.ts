const MAX_PATTERN_LENGTH = 4_096;
const MAX_NFA_STATES = 4_096;
const MAX_REGEX_DEPTH = 64;
const MAX_REGEX_STEPS = 5_000_000;

const OP_SPLIT = 0;
const OP_MATCH = 1;
const OP_ANCHOR = 2;
const OP_LOOK = 3;
const OP_ACCEPT = 4;

const LOOK_MODES: Readonly<Record<string, number>> = { "(?=": 0, "(?!": 1, "(?<=": 2, "(?<!": 3 };
const ATOM_RE =
  /\[(?:\\[\s\S]|[^\]\\])*\]|\\(?:[pP]\{[^}]*\}|u\{[^}]*\}|u[dD][89abAB]..(?:\\u[dD][c-fC-F]..)?|u.{4}|x..|c.|[\s\S])|\(\?(?:<[=!]|<[^>]*>|[ims-]*:|[=!:])|[\s\S]/uy;
const QUANT_RE = /(?:([*+?])|\{(\d+)(?:(,)(\d*))?\})\??/uy;

const BUDGET_ERR = Symbol();
const UNSUPPORTED_ERR = Symbol();

type CharPred = (cp: number) => boolean;
type LookSpec = readonly [id: number, sub: NfaProgram];
type NfaState = [op: number, out1: number, arg: number, aux?: CharPred | LookSpec];
type NfaProgram = readonly [start: number, startAnchored: boolean, states: readonly NfaState[]];
type Frag = readonly [entry: number, exits: readonly number[], anchored: boolean];

export type CompiledRegex = readonly [hasLook: boolean, program: NfaProgram] | null;
export type CompileRegexResult = CompiledRegex | "invalid" | "unsupported";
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
  if (source.length > MAX_PATTERN_LENGTH) return null;
  try {
    new RegExp(source, "u");
  } catch {
    return "invalid";
  }

  const len = source.length;
  const predCache = new Map<string, CharPred>();
  let totalStates = 0;
  let lookCount = 0;
  let pos = 0;

  const singleCharPred = (atom: string, ignoreCase: boolean): CharPred => {
    const key = (ignoreCase ? "i" : "u") + atom;
    let fn = predCache.get(key);
    if (fn === undefined) {
      const re = new RegExp(`^${atom}$`, ignoreCase ? "iu" : "u");
      const mask = new Uint32Array(4);
      for (let cp = 0; cp < 128; cp += 1) {
        if (re.test(String.fromCharCode(cp))) mask[cp >> 5]! |= 1 << (cp & 31);
      }
      fn = (cp) =>
        cp < 128 ? ((mask[cp >> 5]! >>> (cp & 31)) & 1) !== 0 : re.test(String.fromCodePoint(cp));
      predCache.set(key, fn);
    }
    return fn;
  };

  const compileSub = (flags: number, depth: number): NfaProgram => {
    const states: NfaState[] = [];
    const emit = (op: number, o1: number, arg: number, aux?: CharPred | LookSpec): number => {
      if ((totalStates += 1) > MAX_NFA_STATES) throw BUDGET_ERR;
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
      if (curDepth > MAX_REGEX_DEPTH) throw BUDGET_ERR;
      let acc = parseSeq(curFlags, curDepth);
      while (pos < len && source[pos] === "|") {
        pos += 1;
        const right = parseSeq(curFlags, curDepth);
        const s = emit(OP_SPLIT, acc[0], right[0]);
        acc = [
          s,
          [...(acc[0] === -1 ? [s * 2] : acc[1]), ...(right[0] === -1 ? [s * 2 + 1] : right[1])],
          acc[2] && right[2],
        ];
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
          const min = simple ? (simple === "+" ? 1 : 0) : Number(lo);
          const max = simple
            ? simple === "?"
              ? 1
              : Infinity
            : comma
              ? hi
                ? Number(hi)
                : Infinity
              : min;
          if (max === 0 || atom[0] === -1) {
            atom = EMPTY_FRAG;
          } else {
            if (min > MAX_NFA_STATES || (max !== Infinity && max > MAX_NFA_STATES)) {
              throw BUDGET_ERR;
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
              atom = [cur[0], [...cur[1], ...skips], cur[2]];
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
          const id = lookCount;
          lookCount += 1;
          const sub = compileSub(nextFlags, curDepth + 1);
          pos += 1;
          return single(OP_LOOK, lookMode, [id, sub]);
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
        if (esc === "k" || (esc >= "1" && esc <= "9")) throw UNSUPPORTED_ERR;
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
    const program = compileSub(0, 0);
    return [lookCount > 0, program];
  } catch (error) {
    if (error === UNSUPPORTED_ERR) return "unsupported";
    if (error === BUDGET_ERR) return null;
    throw error;
  }
}

export function testBoundedRegex(
  compiled: CompiledRegex,
  value: string,
  budget: RegexBudget,
): boolean | undefined {
  if (compiled === null) return undefined;
  const [hasLook, rootProgram] = compiled;
  const lookTables = hasLook ? new Map<number, Uint8Array>() : undefined;
  const len = value.length;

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

  const evalLook = (mode: number, spec: LookSpec, pos: number): boolean | undefined => {
    const [id, sub] = spec;
    let table = lookTables!.get(id);
    if (table === undefined) {
      if (budget[0] + len + 1 > MAX_REGEX_STEPS) return undefined;
      table = new Uint8Array((len + 8) >> 3);
      const ok = mode >= 2 ? execForward(sub, table) : execBackward(sub, table);
      if (ok === undefined) return undefined;
      lookTables!.set(id, table);
    }
    const raw = ((table[pos >> 3]! >> (pos & 7)) & 1) !== 0;
    return (mode & 1) === 1 ? !raw : raw;
  };

  const execForward = (program: NfaProgram, table?: Uint8Array): boolean | undefined => {
    const [start, anchoredStart, states] = program;
    const seen = new Int32Array(states.length);
    const work: number[] = [];
    let cur: number[] = [];
    let next: number[] = [];
    let gen = 0;
    let hasAccept = false;

    const addState = (entry: number, pos: number, target: number[]): boolean => {
      work.length = 0;
      work.push(entry);
      while (work.length > 0) {
        const idx = work.pop()!;
        if (seen[idx] === gen) continue;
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
        } else {
          target.push(idx);
        }
      }
      return true;
    };

    gen += 1;
    if (!addState(start, 0, cur)) return undefined;

    for (let pos = 0; ;) {
      if (hasAccept) {
        if (table === undefined) return true;
        table[pos >> 3]! |= 1 << (pos & 7);
      }
      if (pos >= len || (cur.length === 0 && anchoredStart)) return table !== undefined;
      const cp = value.codePointAt(pos)!;
      const nextPos = pos + (cp > 0xffff ? 2 : 1);
      hasAccept = false;
      next.length = 0;
      gen += 1;
      for (let i = 0; i < cur.length; i += 1) {
        const st = states[cur[i]!]!;
        if ((st[3] as CharPred)(cp) && !addState(st[1], nextPos, next)) return undefined;
      }
      if (!anchoredStart && !addState(start, nextPos, next)) return undefined;
      const swap = cur;
      cur = next;
      next = swap;
      pos = nextPos;
    }
  };

  const execBackward = (program: NfaProgram, table: Uint8Array): boolean | undefined => {
    const [start, , states] = program;
    const n = states.length;
    const revIn: number[][] = Array.from({ length: n }, () => []);
    let accept = n - 1;
    for (let u = 0; u < n; u += 1) {
      const [op, o1, arg] = states[u]!;
      if (op === OP_ACCEPT) accept = u;
      else {
        if (o1 >= 0) revIn[o1]!.push(u);
        if (op === OP_SPLIT && arg >= 0 && arg !== o1) revIn[arg]!.push(u);
      }
    }

    const seen = new Int32Array(n);
    const work: number[] = [];
    let cur: number[] = [];
    let next: number[] = [];
    let gen = 0;
    let hasAccept = false;

    const revAddState = (entry: number, pos: number, target: number[]): boolean => {
      work.length = 0;
      work.push(entry);
      while (work.length > 0) {
        const v = work.pop()!;
        if (seen[v] === gen) continue;
        seen[v] = gen;
        if ((budget[0] += 1) > MAX_REGEX_STEPS) return false;
        if (v === start) hasAccept = true;
        const preds = revIn[v]!;
        for (let i = 0; i < preds.length; i += 1) {
          const u = preds[i]!;
          if ((budget[0] += 1) > MAX_REGEX_STEPS) return false;
          const [op, , arg, aux] = states[u]!;
          if (op === OP_SPLIT) {
            work.push(u);
          } else if (op === OP_ANCHOR) {
            if (matchesAnchor(arg, pos)) work.push(u);
          } else if (op === OP_LOOK) {
            const ok = evalLook(arg, aux as LookSpec, pos);
            if (ok === undefined) return false;
            if (ok) work.push(u);
          } else {
            target.push(u);
          }
        }
      }
      return true;
    };

    gen += 1;
    if (!revAddState(accept, len, cur)) return undefined;

    for (let pos = len; ;) {
      if (hasAccept) table[pos >> 3]! |= 1 << (pos & 7);
      if (pos <= 0) return true;
      let prevPos = pos - 1;
      let cp = value.charCodeAt(prevPos);
      if (cp >= 0xdc00 && cp <= 0xdfff && prevPos > 0) {
        const hi = value.charCodeAt(prevPos - 1);
        if (hi >= 0xd800 && hi <= 0xdbff) {
          prevPos -= 1;
          cp = ((hi - 0xd800) << 10) + (cp - 0xdc00) + 0x10000;
        }
      }
      hasAccept = false;
      next.length = 0;
      gen += 1;
      for (let i = 0; i < cur.length; i += 1) {
        const u = cur[i]!;
        if ((states[u]![3] as CharPred)(cp) && !revAddState(u, prevPos, next)) return undefined;
      }
      if (!revAddState(accept, prevPos, next)) return undefined;
      const swap = cur;
      cur = next;
      next = swap;
      pos = prevPos;
    }
  };

  return execForward(rootProgram);
}
