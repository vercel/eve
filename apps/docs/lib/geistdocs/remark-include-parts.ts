import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

interface MdastNode {
  type: string;
  children?: MdastNode[];
  title?: string | null;
  url?: string;
}

interface VFileLike {
  path?: string;
  history?: string[];
  data?: unknown;
}

interface CompilerData {
  _compiler?: {
    addDependency?: (file: string) => void;
  };
}

interface RemarkProcessorLike {
  parse(value: string): MdastNode;
}

const INCLUDE_TITLE = "eve:include";
const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;

function includeTarget(node: MdastNode): string | null {
  if (node.type !== "paragraph" || !Array.isArray(node.children) || node.children.length !== 1) {
    return null;
  }
  const only = node.children[0];
  if (
    only?.type === "link" &&
    only.title === INCLUDE_TITLE &&
    typeof only.url === "string" &&
    (only.url.startsWith("./") || only.url.startsWith("../"))
  ) {
    return only.url;
  }
  return null;
}

function spliceIncludes(
  parse: (source: string) => MdastNode,
  tree: MdastNode,
  currentFilePath: string,
  seen: Set<string>,
  addDependency?: (file: string) => void,
): void {
  if (!Array.isArray(tree.children)) return;
  const baseDir = dirname(currentFilePath);
  const nextChildren: MdastNode[] = [];

  for (const child of tree.children) {
    const target = includeTarget(child);
    if (!target) {
      spliceIncludes(parse, child, currentFilePath, seen, addDependency);
      nextChildren.push(child);
      continue;
    }

    const absTarget = resolve(baseDir, target);
    const relFromBase = relative(baseDir, absTarget);
    if (relFromBase.startsWith("..")) {
      throw new Error(
        `remarkIncludeParts: include target "${target}" in "${currentFilePath}" escapes its directory.`,
      );
    }
    if (!existsSync(absTarget)) {
      throw new Error(
        `remarkIncludeParts: missing include target "${target}" referenced from "${currentFilePath}".`,
      );
    }
    if (seen.has(absTarget)) {
      throw new Error(`remarkIncludeParts: cyclic include detected at "${absTarget}".`);
    }

    addDependency?.(absTarget);
    const raw = readFileSync(absTarget, "utf8").replace(FRONTMATTER_RE, "");
    const parsed = parse(raw);
    const nextSeen = new Set(seen);
    nextSeen.add(absTarget);
    spliceIncludes(parse, parsed, absTarget, nextSeen, addDependency);
    if (Array.isArray(parsed.children)) {
      nextChildren.push(...parsed.children);
    }
  }

  tree.children = nextChildren;
}

/**
 * Splices `[Title](./_parts/foo.mdx "eve:include")` paragraphs with the parsed
 * MDAST of the target partial so the docs site renders one continuous page,
 * TOC, and search document while keeping individual files small on disk.
 */
export function remarkIncludeParts(this: RemarkProcessorLike) {
  const parse = (source: string) => this.parse(source);
  return (tree: MdastNode, file: VFileLike): void => {
    const filePath = file.path ?? file.history?.[0];
    if (!filePath) return;
    const absPath = resolve(filePath);
    const compiler = (file.data as CompilerData | undefined)?._compiler;
    const addDependency = compiler?.addDependency?.bind(compiler);
    spliceIncludes(parse, tree, absPath, new Set([absPath]), addDependency);
  };
}
