import { describe, expect, it } from "vitest";

import {
  MAX_SKILL_FILE_BYTES,
  type SkillFileSource,
  SkillReadError,
} from "#channel/skill-files.js";
import { createMcpSkillsFeature, type McpSkillSource } from "#channels/mcp/skills.js";
import { createMcpStreamableHttpServer } from "#channels/mcp/streamable-http-server.js";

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
      "yaml-fence": {
        "SKILL.md": '---yaml\nname: yaml-fence\ndescription: "Fenced YAML."\n---\nBody\n',
        "notes.md": "notes\n",
      },
      "yaml-anchor": {
        "SKILL.md": "---\nname: yaml-anchor\ndescription: &d Anchored.\nsummary: *d\n---\nBody\n",
        "notes.md": "notes\n",
      },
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
    expect((await call("resources/templates/list")).result?.resourceTemplates).toEqual([
      { name: "io.modelcontextprotocol/skills", uriTemplate: "skill://{+path}" },
    ]);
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
        ["__proto__"]: "proto-file\n",
        "notes.constructor": "text\n",
        "x.__proto__": new Uint8Array([0, 1, 2]),
        "y.hasOwnProperty": "text\n",
      },
    });
    const get = await call("skills/get", { uri: "skill://proto/SKILL.md" });
    expect(get.result?.skill?.resources.map((r: { uri: string }) => r.uri)).toContain(
      "skill://proto/__proto__",
    );
    const read = async (path: string) =>
      (await call("resources/read", { uri: `skill://proto/${path}` })).result?.contents[0];
    expect(await read("__proto__")).toEqual({
      uri: "skill://proto/__proto__",
      mimeType: "text/plain",
      text: "proto-file\n",
    });
    expect(await read("notes.constructor")).toEqual({
      uri: "skill://proto/notes.constructor",
      mimeType: "text/plain",
      text: "text\n",
    });
    expect((await read("x.__proto__"))?.mimeType).toBe("application/octet-stream");
    expect((await read("y.hasOwnProperty"))?.mimeType).toBe("text/plain");
  });

  it("maps namespaced extension skills (<ext>__<skill>) to valid served names while reading from sourceName", async () => {
    const call = handler({
      "graph__company-graph": {
        "SKILL.md": "---\nname: company-graph\ndescription: Query the company graph.\n---\nBody\n",
        "references/schema.md": "Schema notes\n",
      },
    });
    const list = await call("skills/list");
    expect(list.result?.skills).toHaveLength(1);
    expect(list.result?.skills[0]).toMatchObject({
      frontmatter: { description: "Query the company graph.", name: "graph-company-graph" },
      uri: "skill://graph-company-graph/SKILL.md",
    });

    const get = await call("skills/get", { uri: "skill://graph-company-graph/SKILL.md" });
    expect(get.result?.skill?.uri).toBe("skill://graph-company-graph/SKILL.md");

    const ref = await call("resources/read", {
      uri: "skill://graph-company-graph/references/schema.md",
    });
    expect(ref.result?.contents[0]).toEqual({
      mimeType: "text/markdown",
      text: "Schema notes\n",
      uri: "skill://graph-company-graph/references/schema.md",
    });
  });
});

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Buffer.from(digest).toString("hex");
}
