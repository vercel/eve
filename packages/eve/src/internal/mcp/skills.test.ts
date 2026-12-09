import { describe, expect, it } from "vitest";

import {
  MAX_SKILL_FILE_BYTES,
  type SkillFileSource,
  SkillReadError,
} from "#channel/skill-files.js";
import { setLogRecordSubscriber, type LogRecord } from "#internal/logging.js";
import { createMcpSkillsFeature, type McpSkillSource } from "#internal/mcp/skills.js";
import { createMcpStreamableHttpServer } from "#internal/mcp/streamable-http-server.js";

type Files = Readonly<Record<string, string | Uint8Array | null | (() => string)>>;

const PROTOCOL = "2026-07-28";
const encode = (content: string | Uint8Array) =>
  typeof content === "string" ? new TextEncoder().encode(content) : content;

function skillSource(skills: Readonly<Record<string, Files>>) {
  const calls = { list: new Map<string, number>(), read: new Map<string, number>() };
  const count = (calls: Map<string, number>, key: string) =>
    calls.set(key, (calls.get(key) ?? 0) + 1);
  const files: SkillFileSource = {
    async listFiles(skill) {
      count(calls.list, skill);
      return Object.entries(skills[skill] ?? {})
        .filter(([path]) => !path.endsWith("/"))
        .map(([path, content]) => ({
          path,
          size: content === null || typeof content === "function" ? 1 : encode(content).length,
        }))
        .sort((left, right) => (left.path < right.path ? -1 : 1));
    },
    async listDirectories(skill) {
      const directories = new Set<string>();
      for (const path of Object.keys(skills[skill] ?? {})) {
        const segments = path.split("/").filter(Boolean);
        const depth = path.endsWith("/") ? segments.length : segments.length - 1;
        for (let index = 1; index <= depth; index += 1) {
          directories.add(segments.slice(0, index).join("/"));
        }
      }
      return [...directories].sort();
    },
    async readFile(skill, path) {
      count(calls.read, `${skill}/${path}`);
      const content = skills[skill]?.[path];
      if (content === undefined || content === null) {
        throw new SkillReadError("unknown-file", `Skill "${skill}" has no file "${path}".`);
      }
      return encode(typeof content === "function" ? content() : content);
    },
  };
  const source: McpSkillSource = {
    files,
    skills: Object.keys(skills).map((name) => ({ name, description: "Catalog description." })),
  };
  return { calls, source };
}

function handler(skills: Readonly<Record<string, Files>>, source = skillSource(skills).source) {
  return async (method: string, params: Record<string, unknown> = {}) => {
    const mcp = createMcpStreamableHttpServer({
      authenticate: async () => null,
      features: [createMcpSkillsFeature(source)],
      name: "eve-skills-test",
      version: "0.0.0",
    });
    const _meta = {
      "io.modelcontextprotocol/clientCapabilities": {},
      "io.modelcontextprotocol/clientInfo": { name: "skills-test", version: "0.0.0" },
      "io.modelcontextprotocol/protocolVersion": PROTOCOL,
    };
    const request = new Request("https://agent.example/eve/v1/mcp", {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params: { ...params, _meta } }),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-method": method,
        "mcp-protocol-version": PROTOCOL,
        ...(method === "resources/read" && { "mcp-name": String(params.uri) }),
      },
      method: "POST",
    });
    return (await (await mcp(request)).json()) as { result?: Record<string, any>; error?: object };
  };
}

async function surfaces(call: ReturnType<typeof handler>, names: readonly string[]) {
  const listed = (await call("skills/list")).result?.skills.map((s: { uri: string }) => s.uri);
  const resources = (await call("resources/list")).result?.resources.map(
    (r: { uri: string }) => r.uri,
  );
  const served: Record<string, boolean[]> = {};
  for (const name of names) {
    const root = `skill://${encodeURIComponent(name)}`;
    const entry = `${root}/SKILL.md`;
    served[name] = [
      listed.includes(entry),
      resources.includes(entry),
      (await call("skills/get", { uri: entry })).result !== undefined,
      (await call("resources/read", { uri: entry })).result !== undefined,
      (await call("resources/read", { uri: `${root}/notes.md` })).result !== undefined,
      (await call("resources/directory/read", { uri: root })).result !== undefined,
    ];
  }
  return served;
}

const doc = (name: string, description: string) => ({
  "SKILL.md": `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\nBody\n`,
  "notes.md": "notes\n",
});
const max = "a".repeat(64);
const every = Array(6).fill(true);
const none = Array(6).fill(false);
const bulky: Record<string, string> = doc("bulky", "Too much.");
for (let index = 0; index < 33; index += 1) {
  bulky[`data/part-${index}.txt`] = "z".repeat(MAX_SKILL_FILE_BYTES);
}
const crowded: Record<string, string> = doc("crowded", "Too many files.");
for (let index = 0; index < 511; index += 1) crowded[`data/${index}.txt`] = "";

describe("MCP skills (SEP-2640)", () => {
  it("serves a skill whole on every surface or not at all", async () => {
    const served: Record<string, Files> = {
      a: doc("a", "x"),
      [max]: doc(max, "d".repeat(1024)),
      "multi-byte": doc("multi-byte", "é".repeat(1024)),
      synthesized: { "SKILL.md": "Body\n", "notes.md": "notes\n" },
      "lower-entry": { "skill.md": "Body\n", "notes.md": "notes\n" },
    };
    const refused: Record<string, Files> = {
      Hello_World: doc("Hello_World", "Underscore."),
      [`${max}a`]: doc(`${max}a`, "Name too long."),
      "double--hyphen": doc("double--hyphen", "Consecutive hyphens."),
      "blank-desc": doc("blank-desc", "   "),
      "long-desc": doc("long-desc", "d".repeat(1025)),
      broken: { "SKILL.md": "---\nname: broken\ndescription: [unclosed\n---\n", "notes.md": "n" },
      binary: { "SKILL.md": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]), "notes.md": "n" },
      "no-entry": { "notes.md": "n" },
      "two-entries": { ...doc("two-entries", "Twice."), "skill.md": "Again\n" },
      "over-cap-file": {
        ...doc("over-cap-file", "Big."),
        "big.md": "x".repeat(MAX_SKILL_FILE_BYTES + 1),
      },
      unreadable: { ...doc("unreadable", "Gone."), "gone.md": null },
      bulky,
      crowded,
    };
    const call = handler({ ...served, ...refused });
    const result = await surfaces(call, [...Object.keys(served), ...Object.keys(refused)]);
    for (const name of Object.keys(served)) expect(result[name], name).toEqual(every);
    for (const name of Object.keys(refused)) expect(result[name], name).toEqual(none);

    const get = await call("skills/get", { uri: "skill://synthesized/SKILL.md" });
    const synthesized =
      '---\nname: "synthesized"\ndescription: "Catalog description."\n---\nBody\n';
    expect(get.result?.skill).toEqual({
      uri: "skill://synthesized/SKILL.md",
      frontmatter: { name: "synthesized", description: "Catalog description." },
      resources: [
        {
          uri: "skill://synthesized/SKILL.md",
          digest: `sha256:${await sha256(synthesized)}`,
          size: synthesized.length,
        },
        {
          uri: "skill://synthesized/notes.md",
          digest: `sha256:${await sha256("notes\n")}`,
          size: 6,
        },
      ],
    });
    const read = await call("resources/read", { uri: "skill://synthesized/SKILL.md" });
    expect(read.result?.contents).toEqual([
      { uri: "skill://synthesized/SKILL.md", mimeType: "text/markdown", text: synthesized },
    ]);
  });
});

describe("MCP skills catalog", () => {
  it("advertises resources without list-changed notifications", async () => {
    const call = handler({ hinted: doc("hinted", "Cached.") });
    const { result } = await call("server/discover");
    expect(result?.capabilities).toEqual({
      extensions: { "io.modelcontextprotocol/skills": { directoryRead: true } },
      resources: { listChanged: false },
    });
  });

  it("lists and reads each skill once while its description is stable", async () => {
    const skills = { a: doc("a", "First."), b: doc("b", "Second.") };
    const { calls, source } = skillSource(skills);
    const call = handler(skills, source);
    for (let request = 0; request < 3; request += 1) {
      expect((await call("skills/list")).result?.skills).toHaveLength(2);
      expect((await call("resources/list")).result?.resources).toHaveLength(2);
      expect((await call("skills/get", { uri: "skill://a/SKILL.md" })).result).toBeDefined();
      expect((await call("resources/read", { uri: "skill://b/SKILL.md" })).result).toBeDefined();
    }
    expect([...calls.list]).toEqual([
      ["a", 1],
      ["b", 1],
    ]);
    expect([...calls.read]).toEqual([
      ["a/SKILL.md", 1],
      ["a/notes.md", 1],
      ["b/SKILL.md", 1],
      ["b/notes.md", 1],
    ]);

    expect((await call("resources/read", { uri: "skill://a/notes.md" })).result).toBeDefined();
    expect(calls.read.get("a/notes.md")).toBe(2);

    const recompiled = skillSource(skills);
    expect((await handler(skills, recompiled.source)("skills/list")).result?.skills).toHaveLength(
      2,
    );
    expect([...recompiled.calls.list]).toEqual([
      ["a", 1],
      ["b", 1],
    ]);
  });

  it("retries a skill whose file read failed transiently", async () => {
    let reads = 0;
    const skills = {
      flaky: {
        ...doc("flaky", "Reads once it settles."),
        "notes.md": () => {
          reads += 1;
          if (reads === 1) throw new Error("EIO: transient");
          return "notes\n";
        },
      },
    };
    const { calls, source } = skillSource(skills);
    const call = handler(skills, source);
    const first = await call("skills/list");
    expect(first.error).toBeDefined();
    expect(first.result).toBeUndefined();

    const second = await call("skills/list");
    expect(second.result?.skills.map((s: { uri: string }) => s.uri)).toEqual([
      "skill://flaky/SKILL.md",
    ]);
    expect(reads).toBe(2);
    expect(calls.list.get("flaky")).toBe(2);
  });

  it("retries a skill whose listing failed transiently", async () => {
    const skills = { listed: doc("listed", "Lists once it settles.") };
    const { source } = skillSource(skills);
    let listings = 0;
    const call = handler(skills, {
      ...source,
      files: {
        ...source.files,
        async listFiles(skill) {
          listings += 1;
          if (listings === 1) throw new Error("EIO: transient");
          return await source.files.listFiles(skill);
        },
      },
    });
    expect((await call("skills/list")).error).toBeDefined();
    expect((await call("skills/list")).result?.skills).toHaveLength(1);
    expect(listings).toBe(2);
  });

  it("carries the list cache hint on every skill and resource method", async () => {
    const call = handler({ hinted: doc("hinted", "Cached.") });
    const hint = { cacheScope: "private", ttlMs: 5 * 60 * 1000 };
    for (const [method, params] of [
      ["skills/list", {}],
      ["skills/get", { uri: "skill://hinted/SKILL.md" }],
      ["resources/list", {}],
      ["resources/templates/list", {}],
      ["resources/read", { uri: "skill://hinted/notes.md" }],
      ["resources/directory/read", { uri: "skill://hinted" }],
    ] as const) {
      const { result } = await call(method, params);
      expect(result, method).toMatchObject(hint);
    }
  });

  it("reports a file removed after listing as an unknown resource", async () => {
    let gone = false;
    let failing = false;
    const call = handler({
      moved: {
        ...doc("moved", "Loses a file."),
        "notes.md": () => {
          if (gone)
            throw new SkillReadError("unknown-file", 'Skill "moved" has no file "notes.md".');
          if (failing) throw new Error("EIO: storage failure");
          return "notes\n";
        },
      },
    });
    expect((await call("skills/list")).result?.skills).toHaveLength(1);

    gone = true;
    expect((await call("resources/read", { uri: "skill://moved/notes.md" })).error).toMatchObject({
      code: -32602,
    });
    gone = false;
    failing = true;
    expect((await call("resources/read", { uri: "skill://moved/notes.md" })).error).toMatchObject({
      code: -32603,
    });
  });

  it("lists every directory, empty ones included", async () => {
    const call = handler({
      tree: {
        ...doc("tree", "Has empty directories."),
        "templates/": "",
        "scripts/run.sh": "echo\n",
        "scripts/nested/": "",
      },
    });
    const list = async (uri: string) => await call("resources/directory/read", { uri });
    expect((await list("skill://tree")).result?.resources).toEqual([
      { uri: "skill://tree/SKILL.md", name: "SKILL.md", mimeType: "text/markdown" },
      { uri: "skill://tree/notes.md", name: "notes.md", mimeType: "text/markdown" },
      { uri: "skill://tree/scripts", name: "scripts", mimeType: "inode/directory" },
      { uri: "skill://tree/templates", name: "templates", mimeType: "inode/directory" },
    ]);
    expect((await list("skill://tree/scripts")).result?.resources).toEqual([
      { uri: "skill://tree/scripts/nested", name: "nested", mimeType: "inode/directory" },
      { uri: "skill://tree/scripts/run.sh", name: "run.sh", mimeType: "text/x-shellscript" },
    ]);
    expect((await list("skill://tree/templates")).result?.resources).toEqual([]);
    expect((await list("skill://tree/scripts/nested")).result?.resources).toEqual([]);
    for (const uri of [
      "skill://tree/missing",
      "skill://tree/notes.md",
      "skill://tree/templates/x",
    ]) {
      expect((await list(uri)).error, uri).toMatchObject({ code: -32602 });
    }
  });

  it("does not resolve MIME types from Object.prototype", async () => {
    const call = handler({
      proto: {
        ...doc("proto", "Prototype-named files."),
        "notes.constructor": "text\n",
        "x.__proto__": new Uint8Array([0, 1, 2]),
        "y.hasOwnProperty": "text\n",
      },
    });
    const read = async (path: string) =>
      (await call("resources/read", { uri: `skill://proto/${path}` })).result?.contents[0];
    expect(await read("notes.constructor")).toEqual({
      uri: "skill://proto/notes.constructor",
      mimeType: "text/plain",
      text: "text\n",
    });
    expect((await read("x.__proto__"))?.mimeType).toBe("application/octet-stream");
    expect((await read("y.hasOwnProperty"))?.mimeType).toBe("text/plain");
  });

  it("serves extension-namespaced skills under a hyphenated SEP-2640 name", async () => {
    const warnings = await captureWarnings(async () => {
      const { calls, source } = skillSource({
        "graph__company-graph": {
          ...doc("company-graph", "Query the company knowledge graph."),
          "references/schema.md": "schema\n",
        },
      });
      const call = handler({}, source);
      expect(await surfaces(call, ["graph-company-graph", "graph__company-graph"])).toEqual({
        "graph-company-graph": every,
        "graph__company-graph": none,
      });

      const servedDoc =
        '---\nname: "graph-company-graph"\ndescription: "Query the company knowledge graph."\n---\nBody\n';
      const get = await call("skills/get", { uri: "skill://graph-company-graph/SKILL.md" });
      expect(get.result?.skill).toEqual({
        uri: "skill://graph-company-graph/SKILL.md",
        frontmatter: {
          name: "graph-company-graph",
          description: "Query the company knowledge graph.",
        },
        resources: [
          {
            uri: "skill://graph-company-graph/SKILL.md",
            digest: `sha256:${await sha256(servedDoc)}`,
            size: servedDoc.length,
          },
          {
            uri: "skill://graph-company-graph/notes.md",
            digest: `sha256:${await sha256("notes\n")}`,
            size: 6,
          },
          {
            uri: "skill://graph-company-graph/references/schema.md",
            digest: `sha256:${await sha256("schema\n")}`,
            size: 7,
          },
        ],
      });
      expect((await call("resources/list")).result?.resources).toEqual([
        {
          uri: "skill://graph-company-graph/SKILL.md",
          name: "graph-company-graph",
          description: "Query the company knowledge graph.",
          mimeType: "text/markdown",
          size: servedDoc.length,
        },
      ]);
      expect(
        (await call("resources/read", { uri: "skill://graph-company-graph/references/schema.md" }))
          .result?.contents,
      ).toEqual([
        {
          uri: "skill://graph-company-graph/references/schema.md",
          mimeType: "text/markdown",
          text: "schema\n",
        },
      ]);
      expect(
        (await call("resources/directory/read", { uri: "skill://graph-company-graph" })).result
          ?.resources,
      ).toEqual([
        {
          uri: "skill://graph-company-graph/SKILL.md",
          name: "SKILL.md",
          mimeType: "text/markdown",
        },
        {
          uri: "skill://graph-company-graph/notes.md",
          name: "notes.md",
          mimeType: "text/markdown",
        },
        {
          uri: "skill://graph-company-graph/references",
          name: "references",
          mimeType: "inode/directory",
        },
      ]);
      expect(calls.read.get("graph__company-graph/references/schema.md")).toBe(2);
    });
    expect(warnings).toEqual([]);
  });

  it("handles collisions when mapped extension names match another skill", async () => {
    const warnings = await captureWarnings(async () => {
      const call = handler({
        alpha__beta: doc("beta", "From extension."),
        "alpha-beta": doc("alpha-beta", "Exact skill."),
        "one-two__three": doc("three", "First mapped."),
        "one__two-three": doc("two-three", "Second mapped."),
      });
      expect(await surfaces(call, ["alpha-beta", "one-two-three"])).toEqual({
        "alpha-beta": every,
        "one-two-three": none,
      });
      const get = await call("skills/get", { uri: "skill://alpha-beta/SKILL.md" });
      expect(get.result?.skill.frontmatter).toEqual({
        name: "alpha-beta",
        description: "Exact skill.",
      });
    });
    expect(warnings).toEqual([
      'mcpChannel does not serve the skill "alpha__beta": its MCP name "alpha-beta" conflicts with "alpha-beta".',
      'mcpChannel does not serve the skill "one-two__three": its MCP name "one-two-three" conflicts with "one__two-three".',
      'mcpChannel does not serve the skill "one__two-three": its MCP name "one-two-three" conflicts with "one-two__three".',
    ]);
  });

  it("warns about the invalid skill name instead of SKILL.md frontmatter", async () => {
    const tooLong = `${"a".repeat(32)}__${"b".repeat(32)}`;
    const { calls, source } = skillSource({
      Bad_Name: doc("bad-name", "Valid frontmatter, invalid runtime name."),
      ext__bad_name: doc("bad-name", "Underscore inside extension skill."),
      ext___triple: doc("triple", "Triple underscore."),
      [tooLong]: doc("short", "Combined served name exceeds 64 chars."),
    });
    const warnings = await captureWarnings(async () => {
      const call = handler({}, source);
      expect((await call("skills/list")).result?.skills).toEqual([]);
    });
    expect(calls.list.size).toBe(0);
    expect(calls.read.size).toBe(0);
    expect(warnings).toEqual([
      'mcpChannel does not serve the skill "Bad_Name": its name does not meet the Agent Skills format (1 to 64 lowercase letters, digits, and single hyphens).',
      `mcpChannel does not serve the skill "${tooLong}": its name does not meet the Agent Skills format (1 to 64 lowercase letters, digits, and single hyphens).`,
      'mcpChannel does not serve the skill "ext___triple": its name does not meet the Agent Skills format (1 to 64 lowercase letters, digits, and single hyphens).',
      'mcpChannel does not serve the skill "ext__bad_name": its name does not meet the Agent Skills format (1 to 64 lowercase letters, digits, and single hyphens).',
    ]);
  });
});

async function captureWarnings(run: () => Promise<void>): Promise<string[]> {
  const records: LogRecord[] = [];
  setLogRecordSubscriber((record) => {
    if (record.namespace === "mcp.skills" && record.level === "warn") records.push(record);
  });
  try {
    await run();
  } finally {
    setLogRecordSubscriber(undefined);
  }
  return records.map((record) => record.message);
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Buffer.from(digest).toString("hex");
}
