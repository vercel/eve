import { describe, expect, it } from "vitest";

import { createContentfulEntry } from "./create";
import { contentfulCreateInputSchema } from "./input-schemas";
import { PAGE_ROUTES, QUERY_SPACES } from "./model";
import { contentType, createCmaFake, link } from "./testing/cma";
import type { CmaResource } from "./testing/cma";
import type { RawContentType } from "./types";

const input = {
  assets: null,
  contentTypeId: "codeBlock",
  fields: [{ fieldId: "code", value: "console.log('hello')" }],
  resumeFrom: null,
  space: "docs" as const,
};
const modelFields = [
  { id: "code", name: "Code", required: true, type: "Text" },
  {
    id: "language",
    name: "Language",
    type: "Symbol",
    validations: [{ in: ["javascript", "python"] }],
  },
  {
    id: "blocks",
    items: {
      linkType: "Entry",
      type: "Link",
      validations: [{ linkContentType: ["codeBlock"] }],
    },
    name: "Blocks",
    type: "Array",
  },
  { id: "image", linkType: "Asset", name: "Image", type: "Link" },
  { id: "body", name: "Body", type: "RichText" },
  { id: "object", name: "Object", type: "Object" },
  { id: "location", name: "Location", type: "Location" },
  { disabled: true, id: "disabled", name: "Disabled", type: "Symbol" },
] satisfies RawContentType["fields"];

const liveEntry = (id: string, sys: Partial<CmaResource["sys"]> = {}) => ({
  fields: {},
  sys: {
    contentType: link("codeBlock", "ContentType"),
    id,
    publishedVersion: 3,
    version: 5,
    ...sys,
  },
});
const liveAsset = (id: string, sys: Partial<CmaResource["sys"]> = {}) => ({
  fields: { file: { "en-US": { url: `//images.ctfassets.net/${id}` } } },
  sys: { id, publishedVersion: 1, version: 2, ...sys },
});
const cma = (seed: { assets?: CmaResource[]; entries?: CmaResource[] } = {}) =>
  createCmaFake({
    contentTypes: (id) => contentType(id, modelFields),
    ...seed,
  });
const methods = (fake: ReturnType<typeof cma>) =>
  fake.requests().map(({ method }) => method);
const isEntryCreate = (request: {
  action: string | null;
  collection: string | null;
  method: string;
}) =>
  request.method === "PUT" &&
  request.collection === "entries" &&
  request.action === null;
const DETERMINISTIC_ENTRY_ID = /^contentful-[0-9a-f]{32}-entry$/u;
const spaceOf = (spaceId: string) =>
  // SAFETY: Object.keys enumerates this exact configured-space map; its returned strings are keys of that map.
  (Object.keys(QUERY_SPACES) as (keyof typeof QUERY_SPACES)[]).find(
    (space) => QUERY_SPACES[space] === spaceId
  );

describe("Contentful supporting entry creation", () => {
  it.each([
    ["docs", "sample-docs"],
    ["site", "sample-site"],
  ] as const)(
    "creates and publishes a component in %s using en-US and a deterministic client entry ID",
    async (space, spaceId) => {
      const fake = cma();
      const { signal } = new AbortController();
      const result = await createContentfulEntry({ ...input, space }, signal);
      expect(result.entryId).toMatch(DETERMINISTIC_ENTRY_ID);
      expect(result).toEqual({
        contentTypeId: "codeBlock",
        contentfulUrl: `https://app.contentful.com/spaces/${spaceId}/environments/master/entries/${result.entryId}`,
        entryId: result.entryId,
        environmentId: "master",
        outcome: "created",
        publication: "published",
        spaceId,
        version: 2,
      });
      const [schema, create, publish, ...rest] = fake.requests();
      expect(rest).toEqual([]);
      expect(schema.url.pathname).toBe(
        `/spaces/${spaceId}/environments/master/content_types/codeBlock`
      );
      expect(create.url.href).toBe(
        `https://api.contentful.com/spaces/${spaceId}/environments/master/entries/${result.entryId}`
      );
      expect(create.method).toBe("PUT");
      expect(create.headers.get("X-Contentful-Version")).toBeNull();
      expect(create.headers.get("X-Contentful-Content-Type")).toBe("codeBlock");
      expect(create.init.signal).toBe(signal);
      expect(create.body).toEqual({
        fields: { code: { "en-US": "console.log('hello')" } },
      });
      expect(publish.url.pathname).toBe(
        `/spaces/${spaceId}/environments/master/entries/${result.entryId}/published`
      );
      expect(publish.method).toBe("PUT");
      expect(publish.headers.get("X-Contentful-Version")).toBe("1");
      expect(publish.init.signal).toBe(signal);
      expect(publish.body).toBeUndefined();
      expect(fake.entries.get(result.entryId)?.sys).toMatchObject({
        publishedVersion: 1,
        version: 2,
      });
    }
  );

  it.each(
    Object.values(PAGE_ROUTES).map((route) => [route.contentTypeId, route])
  )(
    "requires the saved creation workflow for routed page %s before any API request",
    async (contentTypeId, route) => {
      const fake = cma();
      const space = spaceOf(route.spaceId);
      expect(space).toBeDefined();
      await expect(
        createContentfulEntry({
          ...input,
          contentTypeId,
          space: space ?? "docs",
        })
      ).rejects.toThrow("Page content type");
      expect(fake.fetch).not.toHaveBeenCalled();
    }
  );

  it("scopes the route disallowlist by space", async () => {
    cma();
    expect(
      await createContentfulEntry({ ...input, contentTypeId: "blogPost" })
    ).toMatchObject({ publication: "published" });
  });

  it("references returned and existing published IDs without publishing their pending changes", async () => {
    const fake = cma({
      assets: [liveAsset("asset")],
      entries: [liveEntry("existing")],
    });
    const child = await createContentfulEntry(input);
    const parent = await createContentfulEntry({
      ...input,
      contentTypeId: "codeBlockTabs",
      fields: [
        ...input.fields,
        {
          fieldId: "blocks",
          value: [link(child.entryId), link("existing")],
        },
        { fieldId: "image", value: link("asset", "Asset") },
      ],
    });
    expect(parent).toMatchObject({ publication: "published" });
    expect(parent.entryId).not.toBe(child.entryId);
    expect(
      fake.writes().map(({ action, id, method }) => [method, id, action])
    ).toEqual([
      ["PUT", child.entryId, null],
      ["PUT", child.entryId, "published"],
      ["PUT", parent.entryId, null],
      ["PUT", parent.entryId, "published"],
    ]);
    expect(
      fake
        .requests()
        .filter(({ url }) => url.searchParams.has("sys.id[in]"))
        .map(({ collection, url }) => [
          collection,
          url.searchParams.get("sys.id[in]"),
        ])
    ).toEqual([
      ["entries", `${child.entryId},existing`],
      ["assets", "asset"],
    ]);
    expect(fake.entries.get("existing")?.sys).toMatchObject({
      publishedVersion: 3,
      version: 5,
    });
    expect(fake.assets.get("asset")?.sys).toMatchObject({
      publishedVersion: 1,
      version: 2,
    });
  });

  it.each([
    ["Entry", "missing", null, "blocks: referenced Entry target was not found"],
    [
      "Entry",
      "draft",
      liveEntry("target", { publishedVersion: undefined, version: 1 }),
      "blocks: referenced Entry target is unpublished or archived",
    ],
    [
      "Entry",
      "archived",
      liveEntry("target", {
        archivedVersion: 6,
        publishedVersion: undefined,
        version: 7,
      }),
      "blocks: referenced Entry target is unpublished or archived",
    ],
    [
      "Entry",
      "wrong-type",
      liveEntry("target", { contentType: link("wrong", "ContentType") }),
      "blocks: reference target has a disallowed content type",
    ],
    ["Asset", "missing", null, "image: referenced Asset target was not found"],
    [
      "Asset",
      "draft",
      liveAsset("target", { publishedVersion: undefined, version: 1 }),
      "image: referenced Asset target is unpublished or archived",
    ],
    [
      "Asset",
      "archived",
      liveAsset("target", {
        archivedVersion: 3,
        publishedVersion: undefined,
        version: 4,
      }),
      "image: referenced Asset target is unpublished or archived",
    ],
  ] as const)(
    "rejects a %s %s target before creation",
    async (linkType, _state, target, message) => {
      const fake = cma(
        linkType === "Entry"
          ? { entries: target ? [target] : [] }
          : { assets: target ? [target] : [] }
      );
      await expect(
        createContentfulEntry({
          ...input,
          fields: [
            ...input.fields,
            linkType === "Entry"
              ? { fieldId: "blocks", value: [link("target")] }
              : { fieldId: "image", value: link("target", "Asset") },
          ],
        })
      ).rejects.toThrow(message);
      expect(fake.writes()).toEqual([]);
    }
  );

  it("rejects a malformed link ID by schema, before looking up references", async () => {
    const fake = cma({ entries: [liveEntry("target")] });
    await expect(
      createContentfulEntry({
        ...input,
        fields: [
          ...input.fields,
          { fieldId: "blocks", value: [link("../escape")] },
        ],
      })
    ).rejects.toThrow("Invalid value for blocks");
    expect(
      fake.requests().some((r) => r.url.searchParams.has("sys.id[in]"))
    ).toBe(false);
    expect(fake.writes()).toEqual([]);
  });

  it("requires at least one field for a supporting entry before any API request", async () => {
    const fake = cma();
    await expect(
      createContentfulEntry({ ...input, fields: [] })
    ).rejects.toThrow("requires at least one field");
    expect(fake.fetch).not.toHaveBeenCalled();
  });

  it("enforces the distinct-reference limit across creation fields before reference lookups", async () => {
    const fake = cma();
    await expect(
      createContentfulEntry({
        ...input,
        fields: [
          ...input.fields,
          {
            fieldId: "blocks",
            value: Array.from({ length: 100 }, (_, index) =>
              link(`target-${index}`)
            ),
          },
          { fieldId: "image", value: link("target-image", "Asset") },
        ],
      })
    ).rejects.toThrow("Creation fields exceed 100 distinct references");
    expect(fake.requests().map(({ collection }) => collection)).toEqual([
      "content_types",
    ]);
  });

  it("rejects more than 100 items in one reference array", async () => {
    const fake = cma({ entries: [liveEntry("target")] });
    await expect(
      createContentfulEntry({
        ...input,
        fields: [
          ...input.fields,
          {
            fieldId: "blocks",
            value: Array.from({ length: 101 }, () => link("target")),
          },
        ],
      })
    ).rejects.toThrow("Invalid value for blocks");
    expect(fake.writes()).toEqual([]);
  });

  it.each(
    [
      [{ fieldId: "language", value: "python" }],
      [{ fieldId: "code", value: "" }],
      [{ fieldId: "code", value: 42 }],
      [...input.fields, { fieldId: "language", value: "invalid" }],
      [...input.fields, { fieldId: "body", value: {} }],
      [...input.fields, { fieldId: "object", value: {} }],
      [...input.fields, { fieldId: "location", value: {} }],
      [...input.fields, { fieldId: "disabled", value: "x" }],
      [...input.fields, { fieldId: "unknown", value: "x" }],
      [...input.fields, { fieldId: "blocks", value: [link("../escape")] }],
    ].map((fields) => ({ fields }))
  )(
    "rejects unsupported or incomplete fields before writes: %j",
    async ({ fields }) => {
      const fake = cma();
      await expect(
        createContentfulEntry({ ...input, fields })
      ).rejects.toThrow();
      expect(fake.writes()).toEqual([]);
    }
  );

  it("rejects malformed inputs and endpoint escapes before any API call", async () => {
    const fake = cma();
    const invalid = [
      { ...input, space: "other" },
      { ...input, contentTypeId: "../guide" },
      { ...input, contentTypeId: "type?x=1" },
      { ...input, contentTypeId: "https://example.com" },
      { ...input, contentTypeId: "x".repeat(129) },
      { ...input, entryId: "existing" },
      { ...input, locale: "en-US" },
      { ...input, headers: {} },
      { ...input, method: "PUT" },
      { ...input, environmentId: "other" },
      { ...input, fields: [...input.fields, ...input.fields] },
      { ...input, fields: [{ fieldId: "code", value: null }] },
      { ...input, fields: [{ fieldId: "code", value: "x".repeat(100_000) }] },
      {
        ...input,
        fields: Array.from({ length: 21 }, (_, i) => ({
          fieldId: `field${i}`,
          value: "x",
        })),
      },
    ];
    for await (const value of invalid) {
      expect(contentfulCreateInputSchema.safeParse(value).success).toBe(false);

      await expect(
        // SAFETY: Intentionally invalid creation values test runtime schema rejection independently of static typing.
        createContentfulEntry(value as typeof input)
      ).rejects.toThrow();
    }
    expect(fake.fetch).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 422, 429, 500])(
    "surfaces creation API %s failures without retrying or publishing",
    async (status) => {
      const fake = cma();
      fake.failWhen(isEntryCreate, status);
      await expect(createContentfulEntry(input)).rejects.toThrow(
        `Contentful API returned ${status}`
      );
      expect(methods(fake)).toEqual(["GET", "PUT"]);
    }
  );

  it("does not retry an uncertain creation", async () => {
    const fake = cma();
    fake.failWhen(isEntryCreate, new TypeError("Connection lost"));
    await expect(createContentfulEntry(input)).rejects.toThrow(
      "Query for the entry before retrying"
    );
    expect(methods(fake)).toEqual(["GET", "PUT"]);
  });

  it.each([409, 422, 500, "network"] as const)(
    "preserves the created ID when publication is unconfirmed: %s",
    async (failure) => {
      const fake = cma();
      fake.failWhen(
        ({ action }) => action === "published",
        failure === "network" ? new TypeError("Connection lost") : failure
      );
      expect(await createContentfulEntry(input)).toMatchObject({
        entryId: expect.stringMatching(DETERMINISTIC_ENTRY_ID),
        error: expect.any(String),
        outcome: "created",
        publication: "unconfirmed",
        version: 1,
      });
      expect(methods(fake)).toEqual(["GET", "PUT", "PUT"]);
    }
  );

  it.each(["GET", "PUT"] as const)(
    "stops subsequent writes when cancelled during %s",
    async (method) => {
      const controller = new AbortController();
      const fake = cma();
      fake.intercept(
        (request) =>
          method === "GET" ? request.method === "GET" : isEntryCreate(request),
        async (_request, proceed) => {
          const response = await proceed();
          controller.abort();
          return response;
        }
      );
      const result = createContentfulEntry(input, controller.signal);
      const assertion =
        method === "GET"
          ? expect(result).rejects.toMatchObject({ name: "AbortError" })
          : expect(result).resolves.toMatchObject({
              entryId: expect.stringMatching(DETERMINISTIC_ENTRY_ID),
              publication: "unconfirmed",
            });
      await assertion;
      expect(
        fake.requests().every(({ init }) => init.signal === controller.signal)
      ).toBe(true);
      expect(methods(fake)).toEqual(
        method === "GET" ? ["GET"] : ["GET", "PUT"]
      );
    }
  );

  it("keeps a confirmed publication when cancelled after the publish response", async () => {
    const controller = new AbortController();
    const fake = cma();
    fake.intercept(
      ({ action }) => action === "published",
      async (_request, proceed) => {
        const response = await proceed();
        controller.abort();
        return response;
      }
    );
    expect(await createContentfulEntry(input, controller.signal)).toMatchObject(
      {
        entryId: expect.stringMatching(DETERMINISTIC_ENTRY_ID),
        publication: "published",
        version: 2,
      }
    );
    expect(methods(fake)).toEqual(["GET", "PUT", "PUT"]);
  });

  it.each([
    ["a different entry ID", { id: "created-other" }],
    ["no published version", { publishedVersion: undefined }],
    ["an archived entry", { archivedVersion: 2 }],
    ["a version that was not incremented", { version: 1 }],
  ] as const)(
    "reports publication as unconfirmed when the publish response has %s",
    async (_case, sys) => {
      const fake = cma();
      fake.intercept(
        ({ action }) => action === "published",
        async (_request, proceed) => {
          const response = await proceed();
          // SAFETY: The fake serializes stored CMA resources; only sys is rewritten.
          const body = (await response.json()) as CmaResource;
          return Response.json(
            { ...body, sys: { ...body.sys, ...sys } },
            { status: response.status }
          );
        },
        1
      );
      expect(await createContentfulEntry(input)).toMatchObject({
        entryId: expect.stringMatching(DETERMINISTIC_ENTRY_ID),
        error: "Contentful did not confirm publication of the created entry.",
        outcome: "created",
        publication: "unconfirmed",
        version: 1,
      });
      expect(methods(fake)).toEqual(["GET", "PUT", "PUT"]);
    }
  );

  it("does no work when already cancelled", async () => {
    const fake = cma();
    await expect(
      createContentfulEntry(input, AbortSignal.abort())
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fake.fetch).not.toHaveBeenCalled();
  });

  it("does not write when schema discovery fails", async () => {
    const fake = createCmaFake();
    await expect(createContentfulEntry(input)).rejects.toThrow("404");
    expect(fake.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { id: "../escape", version: 1 },
    { id: "different-id", version: 1 },
    { id: "fixed-entry" },
    {
      contentType: link("guide", "ContentType"),
      id: "fixed-entry",
      version: 1,
    },
  ])("never publishes malformed creation identity/version: %j", async (sys) => {
    const fake = cma();
    fake.intercept(isEntryCreate, () => Response.json({ sys }));
    const assertion =
      sys.id === "fixed-entry"
        ? expect(
            createContentfulEntry(input, undefined, undefined, "fixed-entry")
          ).resolves.toMatchObject({
            entryId: "fixed-entry",
            publication: "unconfirmed",
          })
        : expect(
            createContentfulEntry(input, undefined, undefined, "fixed-entry")
          ).rejects.toThrow("no valid entry ID");
    await assertion;
    expect(methods(fake)).toEqual(["GET", "PUT"]);
  });

  it.each(["", "../escape", "x".repeat(65)])(
    "rejects invalid client entry ID %j before any API call",
    async (clientEntryId) => {
      const fake = cma();
      await expect(
        createContentfulEntry(input, undefined, undefined, clientEntryId)
      ).rejects.toThrow("Invalid creation entry ID");
      expect(fake.fetch).not.toHaveBeenCalled();
    }
  );

  it("recovers an unpublished draft on replay after a crash right after creation without creating a duplicate", async () => {
    const fake = cma();
    fake.failWhen(
      ({ action }) => action === "published",
      new Error("Connection lost"),
      1
    );
    const first = await createContentfulEntry(input);
    expect(first).toMatchObject({
      publication: "unconfirmed",
      version: 1,
    });
    expect(fake.entries.size).toBe(1);

    const replayed = await createContentfulEntry(input);
    expect(replayed).toEqual({
      contentTypeId: first.contentTypeId,
      contentfulUrl: first.contentfulUrl,
      entryId: first.entryId,
      environmentId: first.environmentId,
      outcome: "existing",
      publication: "published",
      spaceId: first.spaceId,
      version: 2,
    });
    expect(fake.entries.size).toBe(1);
    expect(fake.entries.get(first.entryId)?.sys).toMatchObject({
      publishedVersion: 1,
      version: 2,
    });
  });

  it("returns the existing published entry on replay after a crash post-publish without re-publishing", async () => {
    const fake = cma();
    const first = await createContentfulEntry(input);
    expect(first.publication).toBe("published");
    fake.fetch.mockClear();

    const replayed = await createContentfulEntry(input);
    expect(replayed).toEqual({ ...first, outcome: "existing" });
    expect(fake.entries.size).toBe(1);
    expect(
      fake.requests().filter(({ action }) => action === "published")
    ).toHaveLength(0);
  });

  it("confirms publication when a concurrent attempt publishes between 409 read-back and publish", async () => {
    const fake = cma();
    fake.failWhen(
      ({ action }) => action === "published",
      new Error("Slow first attempt"),
      1
    );
    const first = await createContentfulEntry(input);
    fake.intercept(
      ({ action }) => action === "published",
      async (_request, proceed) => {
        const entry = fake.entries.get(first.entryId);
        if (entry) {
          entry.sys.publishedVersion = 1;
          entry.sys.version = 2;
        }
        return await proceed();
      },
      1
    );
    const replayed = await createContentfulEntry(input);
    expect(replayed).toEqual({
      contentTypeId: first.contentTypeId,
      contentfulUrl: first.contentfulUrl,
      entryId: first.entryId,
      environmentId: first.environmentId,
      outcome: "existing",
      publication: "published",
      spaceId: first.spaceId,
      version: 2,
    });
    expect(fake.entries.size).toBe(1);
  });

  it("derives the same entry ID regardless of field array order or nested JSON key order", async () => {
    const fake = cma({ entries: [liveEntry("existing")] });
    const first = await createContentfulEntry({
      ...input,
      fields: [
        { fieldId: "code", value: "console.log('hello')" },
        {
          fieldId: "blocks",
          value: [{ sys: { id: "existing", linkType: "Entry", type: "Link" } }],
        },
      ],
    });
    const reorderedLink = {
      sys: Object.fromEntries([
        ["type", "Link"],
        ["linkType", "Entry"],
        ["id", "existing"],
      ]),
    };
    const replayed = await createContentfulEntry({
      ...input,
      fields: [
        { fieldId: "blocks", value: [reorderedLink] },
        { fieldId: "code", value: "console.log('hello')" },
      ],
    });
    expect(replayed).toEqual({ ...first, outcome: "existing" });
    expect([...fake.entries.keys()]).toEqual(["existing", first.entryId]);
  });

  it.each([
    [
      "different content type",
      {
        fields: { code: { "en-US": "console.log('hello')" } },
        sys: {
          contentType: link("other", "ContentType"),
          id: "colliding-entry",
          version: 1,
        },
      },
      "no longer matches",
    ],
    [
      "different fields",
      {
        fields: { code: { "en-US": "different" } },
        sys: {
          contentType: link("codeBlock", "ContentType"),
          id: "colliding-entry",
          version: 1,
        },
      },
      "no longer matches",
    ],
    [
      "an externally edited draft",
      {
        fields: { code: { "en-US": "console.log('hello')" } },
        sys: {
          contentType: link("codeBlock", "ContentType"),
          id: "colliding-entry",
          version: 2,
        },
      },
      "changed outside",
    ],
    [
      "an externally edited published entry",
      {
        fields: { code: { "en-US": "console.log('hello')" } },
        sys: {
          contentType: link("codeBlock", "ContentType"),
          id: "colliding-entry",
          publishedVersion: 1,
          version: 3,
        },
      },
      "unexpected publication state",
    ],
    [
      "an archived entry",
      {
        fields: { code: { "en-US": "console.log('hello')" } },
        sys: {
          archivedVersion: 2,
          contentType: link("codeBlock", "ContentType"),
          id: "colliding-entry",
          version: 3,
        },
      },
      "Invalid or archived",
    ],
  ] as const)(
    "rejects 409 conflict read-back without publishing when the existing entry has %s",
    async (_case, existing, message) => {
      const fake = cma({ entries: [existing] });
      await expect(
        createContentfulEntry(input, undefined, undefined, "colliding-entry")
      ).rejects.toThrow(message);
      expect(
        fake.writes().filter(({ action }) => action === "published")
      ).toHaveLength(0);
    }
  );
});
