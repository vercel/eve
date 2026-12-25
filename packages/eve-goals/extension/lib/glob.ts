type GlobState =
  | { kind: "lit"; ch: string }
  | { kind: "qmark" }
  | { kind: "star" }
  | { kind: "globstar" }
  | { kind: "dir_start" }
  | { kind: "dir_body" };

function compileGlob(pattern: string): GlobState[] {
  const states: GlobState[] = [];
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          if (states[states.length - 1]?.kind !== "dir_body") {
            states.push({ kind: "dir_start" }, { kind: "dir_body" });
          }
        } else if (states[states.length - 1]?.kind !== "globstar") {
          states.push({ kind: "globstar" });
        }
      } else if (states[states.length - 1]?.kind !== "star") {
        states.push({ kind: "star" });
      }
    } else if (ch === "?") {
      states.push({ kind: "qmark" });
    } else {
      states.push({ kind: "lit", ch });
    }
  }
  return states;
}

export function matchGlob(pattern: string, path: string): boolean {
  return matchGlobWithMetrics(pattern, path).matched;
}

export function matchGlobWithMetrics(
  pattern: string,
  path: string,
): { matched: boolean; transitions: number } {
  let transitions = 0;
  const states = compileGlob(pattern);
  const accept = states.length;
  let cur = new Uint8Array(accept + 1);
  let next = new Uint8Array(accept + 1);

  const close = (buf: Uint8Array) => {
    for (let s = 0; s < accept; s += 1) {
      if (!buf[s]) continue;
      const st = states[s]!;
      if (st.kind === "star" || st.kind === "globstar") {
        buf[s + 1] = 1;
        transitions += 1;
      } else if (st.kind === "dir_start") {
        buf[s + 1] = 1;
        buf[s + 2] = 1;
        transitions += 2;
      }
    }
  };

  cur[0] = 1;
  close(cur);

  for (let i = 0; i < path.length; i += 1) {
    const ch = path[i]!;
    next.fill(0);
    let any = false;
    for (let s = 0; s < accept; s += 1) {
      if (!cur[s]) continue;
      const st = states[s]!;
      if (st.kind === "lit" && st.ch === ch) {
        next[s + 1] = 1;
        transitions += 1;
        any = true;
      } else if (st.kind === "qmark" && ch !== "/") {
        next[s + 1] = 1;
        transitions += 1;
        any = true;
      } else if (st.kind === "star" && ch !== "/") {
        next[s] = 1;
        transitions += 1;
        any = true;
      } else if (st.kind === "globstar") {
        next[s] = 1;
        transitions += 1;
        any = true;
      } else if (st.kind === "dir_body") {
        next[s] = 1;
        transitions += 1;
        if (ch === "/") {
          next[s + 1] = 1;
          transitions += 1;
        }
        any = true;
      }
    }
    if (!any) return { matched: false, transitions };
    close(next);
    const tmp = cur;
    cur = next;
    next = tmp;
  }

  return { matched: cur[accept] === 1, transitions };
}
