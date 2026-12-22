import { posix } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { isCompiledChannel, setChannelInstrumentationKind } from "#channel/compiled-channel.js";
import { attachSlackFilesWithPause, slackAttachFilesTool } from "#channels/slack/attach-files.js";
import { slackChannel } from "#channels/slack/slackChannel.js";
import type { SlackChannel } from "#channels/slack/types.js";
import { dynamicEvaluate } from "#dynamic/definition.js";
import type { SandboxSession } from "#shared/sandbox-session.js";
import type { ToolDefinition } from "#tools/definition.js";

function stampSlackChannel(channel: SlackChannel, kind = "channel:slack"): SlackChannel {
  if (isCompiledChannel(channel)) {
    setChannelInstrumentationKind(channel, kind);
  }
  return channel;
}

function createFakeSandbox(
  files: Record<string, Uint8Array | string>,
  options: {
    readonly root?: string;
    readonly symlinks?: Record<string, string>;
    readonly directories?: readonly string[];
  } = {},
): SandboxSession {
  const root = options.root ?? "/workspace";
  const symlinks = options.symlinks ?? {};
  const directories = new Set(options.directories ?? []);
  const encoded = new Map<string, Uint8Array>();
  for (const [key, value] of Object.entries(files)) {
    const abs = posix.isAbsolute(key)
      ? posix.normalize(key)
      : posix.normalize(posix.join(root, key));
    encoded.set(abs, typeof value === "string" ? new TextEncoder().encode(value) : value);
  }

  return {
    resolvePath(target: string) {
      return posix.isAbsolute(target) ? target : posix.join(root, target);
    },
    async run({ command }) {
      const quoted = [...command.matchAll(/'((?:[^']|'\\'')*)'/gu)].map((m) =>
        (m[1] ?? "").replaceAll("'\\''", "'"),
      );
      const target = quoted[1] ?? "";
      const canonical = symlinks[target] ?? target;
      if (directories.has(canonical)) return { exitCode: 12, stdout: "", stderr: "" };
      if (!encoded.has(canonical)) return { exitCode: 11, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: `${root}\n${canonical}`, stderr: "" };
    },
    async readFile({ path }) {
      const bytes = encoded.get(path);
      if (!bytes) return null;
      return new ReadableStream<Uint8Array>({
        start(controller) {
          if (bytes.byteLength > 0) controller.enqueue(bytes);
          controller.close();
        },
      });
    },
    spawn: vi.fn(),
    readBinaryFile: vi.fn(),
    readTextFile: vi.fn(),
    writeFile: vi.fn(),
    writeBinaryFile: vi.fn(),
    writeTextFile: vi.fn(),
    writeFiles: vi.fn(),
    removePath: vi.fn(),
  };
}

function createChannelContext(
  channel: SlackChannel,
  metadata: Record<string, unknown> | undefined,
  sandbox: SandboxSession,
  kind = "channel:slack",
) {
  stampSlackChannel(channel, kind);
  return {
    abortSignal: new AbortController().signal,
    channel: { kind, metadata } as never,
    getSandbox: vi.fn(async () => sandbox) as never,
  };
}

function createMockSlackFetch(handlers: {
  readonly getUploadUrl?: (params: URLSearchParams, index: number) => Record<string, unknown>;
  readonly upload?: (
    url: string,
    body: Uint8Array,
    headers: Headers,
  ) => Response | Promise<Response>;
  readonly complete?: (params: URLSearchParams) => Record<string, unknown> | Promise<never>;
  readonly replies?: (params: URLSearchParams, attempt: number) => Record<string, unknown>;
  readonly history?: (params: URLSearchParams, attempt: number) => Record<string, unknown>;
}) {
  let grantIndex = 0;
  let repliesAttempt = 0;
  let historyAttempt = 0;
  const calls: { url: string; method?: string; auth: string | null; body?: string }[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    const bodyText = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url, method: init?.method, auth: headers.get("authorization"), body: bodyText });

    if (url.endsWith("/files.getUploadURLExternal")) {
      const params = new URLSearchParams(bodyText ?? "");
      grantIndex += 1;
      const payload = handlers.getUploadUrl?.(params, grantIndex) ?? {
        ok: true,
        upload_url: `https://slack-test.local/upload/F_${grantIndex}`,
        file_id: `F_${grantIndex}`,
      };
      return Response.json(payload);
    }

    if (url.includes("/upload/")) {
      const bytes =
        init?.body instanceof Uint8Array
          ? init.body
          : new Uint8Array(await new Response(init?.body).arrayBuffer());
      if (handlers.upload) return handlers.upload(url, bytes, headers);
      return new Response("OK", { status: 200 });
    }

    if (url.endsWith("/files.completeUploadExternal")) {
      const params = new URLSearchParams(bodyText ?? "");
      const payload = await (handlers.complete?.(params) ?? { ok: true });
      return Response.json(payload);
    }

    if (url.endsWith("/conversations.replies")) {
      const params = new URLSearchParams(bodyText ?? "");
      repliesAttempt += 1;
      const payload = handlers.replies?.(params, repliesAttempt) ?? {
        ok: true,
        messages: [{ files: [{ id: "F_1" }] }],
      };
      return Response.json(payload);
    }

    if (url.endsWith("/conversations.history")) {
      const params = new URLSearchParams(bodyText ?? "");
      historyAttempt += 1;
      const payload = handlers.history?.(params, historyAttempt) ?? {
        ok: true,
        messages: [{ files: [{ id: "F_1" }] }],
      };
      return Response.json(payload);
    }

    return new Response("not found", { status: 404 });
  };

  return { calls, mockFetch };
}

const noPause = async () => {};

describe("attachSlackFiles", () => {
  it("uploads files in order, preserves extensions, omits bot auth on upload URL, and confirms delivery", async () => {
    const uploadedPayloads: { url: string; auth: string | null; bytes: number[] }[] = [];
    const { calls, mockFetch } = createMockSlackFetch({
      upload(url, bytes, headers) {
        uploadedPayloads.push({
          url,
          auth: headers.get("authorization"),
          bytes: [...bytes],
        });
        return new Response("OK", { status: 200 });
      },
      replies() {
        return {
          ok: true,
          messages: [{ files: [{ id: "F_1" }, { id: "F_2" }] }],
        };
      },
    });

    const channel = slackChannel({
      api: { apiBaseUrl: "https://slack-test.local/api/", fetch: mockFetch },
      credentials: { botToken: ({ teamId }) => `xoxb-${teamId ?? "none"}` },
    });
    const sandbox = createFakeSandbox({
      "outputs/report.csv": "a,b\n1,2\n",
      "chart.png": new Uint8Array([137, 80, 78, 71]),
    });
    const ctx = createChannelContext(
      channel,
      { channelId: "C01", threadTs: "1700000000.000100", installationTeamId: "T_INSTALL" },
      sandbox,
    );

    const result = await attachSlackFilesWithPause(
      ctx,
      channel,
      [
        { path: "outputs/report.csv", filename: "Q4 Report" },
        { path: "/workspace/chart.png", altText: "Latency chart" },
      ],
      {},
      noPause,
    );

    expect(result).toEqual({
      success: true,
      attached: ["Q4 Report.csv", "chart.png"],
    });
    expect(uploadedPayloads).toEqual([
      {
        url: "https://slack-test.local/upload/F_1",
        auth: null,
        bytes: [...new TextEncoder().encode("a,b\n1,2\n")],
      },
      {
        url: "https://slack-test.local/upload/F_2",
        auth: null,
        bytes: [137, 80, 78, 71],
      },
    ]);
    const apiCall = calls.find((c) => c.url.endsWith("/files.getUploadURLExternal"));
    expect(apiCall?.auth).toBe("Bearer xoxb-T_INSTALL");
    const completeCall = calls.find((c) => c.url.endsWith("/files.completeUploadExternal"));
    const completeParams = new URLSearchParams(completeCall?.body ?? "");
    expect(completeParams.get("channel_id")).toBe("C01");
    expect(completeParams.get("thread_ts")).toBe("1700000000.000100");
  });

  it("posts top-level in code channels without replyThreadTs and into replyThreadTs when present", async () => {
    const completeBodies: URLSearchParams[] = [];
    const { mockFetch } = createMockSlackFetch({
      complete(params) {
        completeBodies.push(params);
        return { ok: true };
      },
      history() {
        return { ok: true, messages: [{ files: [{ id: "F_1" }] }] };
      },
      replies() {
        return { ok: true, messages: [{ files: [{ id: "F_2" }] }] };
      },
    });
    const channel = slackChannel({
      api: { apiBaseUrl: "https://slack-test.local/api/", fetch: mockFetch },
      credentials: { botToken: "xoxb-test" },
    });
    const sandbox = createFakeSandbox({ "a.txt": "hello" });

    const topLevel = await attachSlackFilesWithPause(
      createChannelContext(
        channel,
        { channelId: "C_CODE", codeChannel: true, threadTs: null },
        sandbox,
      ),
      channel,
      [{ path: "a.txt" }],
      {},
      noPause,
    );
    expect(topLevel).toEqual({ success: true, attached: ["a.txt"] });
    expect(completeBodies[0]?.get("thread_ts")).toBeNull();

    const threaded = await attachSlackFilesWithPause(
      createChannelContext(
        channel,
        {
          channelId: "C_CODE",
          codeChannel: true,
          threadTs: null,
          replyThreadTs: "1700000000.000999",
        },
        sandbox,
      ),
      channel,
      [{ path: "a.txt" }],
      {},
      noPause,
    );
    expect(threaded).toEqual({ success: true, attached: ["a.txt"] });
    expect(completeBodies[1]?.get("thread_ts")).toBe("1700000000.000999");
  });

  it("blocks outside-workspace paths, symlink escapes, directories, empty/oversized files, bidi names, and non-image altText", async () => {
    const { calls, mockFetch } = createMockSlackFetch({});
    const channel = slackChannel({
      api: { apiBaseUrl: "https://slack-test.local/api/", fetch: mockFetch },
      credentials: { botToken: "xoxb-test" },
    });
    const sandbox = createFakeSandbox(
      {
        "empty.txt": new Uint8Array(0),
        "big.bin": new Uint8Array(12),
        "note.txt": "secret",
        "/etc/passwd": "root:x:0:0",
      },
      {
        symlinks: { "/workspace/escape.txt": "/etc/passwd" },
        directories: ["/workspace/subdir"],
      },
    );
    const ctx = createChannelContext(
      channel,
      { channelId: "C01", threadTs: "1700000000.000100" },
      sandbox,
    );

    await expect(
      attachSlackFilesWithPause(ctx, channel, [{ path: "/etc/passwd" }], {}, noPause),
    ).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("outside the sandbox"),
    });

    await expect(
      attachSlackFilesWithPause(ctx, channel, [{ path: "escape.txt" }], {}, noPause),
    ).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("outside the sandbox"),
    });

    await expect(
      attachSlackFilesWithPause(ctx, channel, [{ path: "subdir" }], {}, noPause),
    ).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("not a regular file"),
    });

    await expect(
      attachSlackFilesWithPause(ctx, channel, [{ path: "missing.txt" }], {}, noPause),
    ).resolves.toMatchObject({ success: false, error: expect.stringContaining("not found") });

    await expect(
      attachSlackFilesWithPause(ctx, channel, [{ path: "empty.txt" }], {}, noPause),
    ).resolves.toMatchObject({ success: false, error: expect.stringContaining("empty") });

    await expect(
      attachSlackFilesWithPause(ctx, channel, [{ path: "big.bin" }], { maxBytes: 10 }, noPause),
    ).resolves.toMatchObject({ success: false, error: expect.stringContaining("limit") });

    await expect(
      attachSlackFilesWithPause(
        ctx,
        channel,
        [{ path: "note.txt", filename: "bad\u202Ename.txt" }],
        {},
        noPause,
      ),
    ).resolves.toMatchObject({ success: false, error: expect.stringContaining("usable filename") });

    await expect(
      attachSlackFilesWithPause(
        ctx,
        channel,
        [{ path: "note.txt", filename: "fake.png", altText: "spoofed" }],
        {},
        noPause,
      ),
    ).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("alt_text is only for images"),
    });

    expect(calls).toHaveLength(0);
  });

  it("rejects untrusted upload URLs, retries transient replies errors, follows pagination, and reports uncertain completion", async () => {
    const sandbox = createFakeSandbox({ "a.txt": "hello" });

    const untrusted = createMockSlackFetch({
      getUploadUrl: () => ({
        ok: true,
        upload_url: "https://evil.example.com/steal",
        file_id: "F_EVIL",
      }),
    });
    const untrustedChannel = slackChannel({
      api: { apiBaseUrl: "https://slack-test.local/api/", fetch: untrusted.mockFetch },
      credentials: { botToken: "xoxb-test" },
    });
    await expect(
      attachSlackFilesWithPause(
        createChannelContext(
          untrustedChannel,
          { channelId: "C01", threadTs: "1700000000.000100" },
          sandbox,
        ),
        untrustedChannel,
        [{ path: "a.txt" }],
        {},
        noPause,
      ),
    ).resolves.toMatchObject({ success: false, error: expect.stringContaining("not trusted") });

    let pollCount = 0;
    const paginated = createMockSlackFetch({
      replies(params, attempt) {
        pollCount = attempt;
        if (attempt === 1) return { ok: false, error: "internal_error" };
        if (!params.get("cursor")) {
          return { ok: true, messages: [], response_metadata: { next_cursor: "page_2" } };
        }
        return { ok: true, messages: [{ files: [{ id: "F_1" }] }] };
      },
    });
    const paginatedChannel = slackChannel({
      api: { apiBaseUrl: "https://slack-test.local/api/", fetch: paginated.mockFetch },
      credentials: { botToken: "xoxb-test" },
    });
    await expect(
      attachSlackFilesWithPause(
        createChannelContext(
          paginatedChannel,
          { channelId: "C01", threadTs: "1700000000.000100" },
          sandbox,
        ),
        paginatedChannel,
        [{ path: "a.txt" }],
        {},
        noPause,
      ),
    ).resolves.toEqual({ success: true, attached: ["a.txt"] });
    expect(pollCount).toBe(3);

    let permanentPolls = 0;
    const permanent = createMockSlackFetch({
      complete: () => ({ ok: false, error: "internal_error" }),
      replies(_params, attempt) {
        permanentPolls = attempt;
        return { ok: false, error: "missing_scope" };
      },
    });
    const permanentChannel = slackChannel({
      api: { apiBaseUrl: "https://slack-test.local/api/", fetch: permanent.mockFetch },
      credentials: { botToken: "xoxb-test" },
    });
    await expect(
      attachSlackFilesWithPause(
        createChannelContext(
          permanentChannel,
          { channelId: "C01", threadTs: "1700000000.000100" },
          sandbox,
        ),
        permanentChannel,
        [{ path: "a.txt" }],
        {},
        noPause,
      ),
    ).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("could not confirm"),
    });
    expect(permanentPolls).toBe(1);
  });

  it("enforces explicit outbound limits independent of inbound uploadPolicy, uses fetch-only transport overrides, reconciles thrown completion calls, and propagates abort signals", async () => {
    const sandbox = createFakeSandbox({ "a.txt": "hello world" });

    const seenUrls: string[] = [];
    const seenSignals: AbortSignal[] = [];
    const fetchOnly: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenUrls.push(url);
      if (init?.signal) seenSignals.push(init.signal);
      if (url.endsWith("/files.getUploadURLExternal")) {
        return Response.json({
          ok: true,
          upload_url: "https://files.slack.com/upload/v1/F_ONLY",
          file_id: "F_ONLY",
        });
      }
      if (url === "https://files.slack.com/upload/v1/F_ONLY") {
        return new Response("OK", { status: 200 });
      }
      if (url.endsWith("/files.completeUploadExternal")) {
        throw new Error("socket hang up");
      }
      if (url.endsWith("/conversations.replies")) {
        return Response.json({ ok: true, messages: [{ files: [{ id: "F_ONLY" }] }] });
      }
      return new Response("not found", { status: 404 });
    };

    const channel = slackChannel({
      api: { fetch: fetchOnly },
      credentials: { botToken: "xoxb-test" },
      uploadPolicy: "disabled",
    });
    const ctx = createChannelContext(
      channel,
      { channelId: "C01", threadTs: "1700000000.000100" },
      sandbox,
    );

    await expect(
      attachSlackFilesWithPause(ctx, channel, [{ path: "a.txt" }], {}, noPause),
    ).resolves.toEqual({ success: true, attached: ["a.txt"] });
    expect(seenUrls).toContain("https://files.slack.com/upload/v1/F_ONLY");
    expect(seenSignals.length).toBeGreaterThanOrEqual(3);

    await expect(
      attachSlackFilesWithPause(ctx, channel, [{ path: "a.txt" }], { maxBytes: 0 }, noPause),
    ).rejects.toThrow(RangeError);
    await expect(
      attachSlackFilesWithPause(
        ctx,
        channel,
        [{ path: "a.txt" }],
        { maxBytes: 26 * 1024 * 1024 },
        noPause,
      ),
    ).rejects.toThrow(RangeError);
    expect(() => slackAttachFilesTool(channel, { maxFiles: 6 })).toThrow(RangeError);

    const controller = new AbortController();
    let pageCalls = 0;
    const aborting = createMockSlackFetch({
      replies() {
        pageCalls += 1;
        controller.abort(new Error("turn cancelled"));
        return { ok: true, messages: [], response_metadata: { next_cursor: "page_2" } };
      },
    });
    const abortChannel = slackChannel({
      api: { apiBaseUrl: "https://slack-test.local/api/", fetch: aborting.mockFetch },
      credentials: { botToken: "xoxb-test" },
    });
    const abortCtx = {
      ...createChannelContext(
        abortChannel,
        { channelId: "C01", threadTs: "1700000000.000100" },
        sandbox,
      ),
      abortSignal: controller.signal,
    };

    await expect(
      attachSlackFilesWithPause(abortCtx, abortChannel, [{ path: "a.txt" }], {}, noPause),
    ).rejects.toThrow("turn cancelled");
    expect(pageCalls).toBe(1);
  });
});

describe("slackAttachFilesTool", () => {
  it("gates on Slack channel, destination metadata, and enabled predicate, and runs beforeAttach hooks", async () => {
    const { mockFetch } = createMockSlackFetch({});
    const channel = stampSlackChannel(
      slackChannel({
        api: { apiBaseUrl: "https://slack-test.local/api/", fetch: mockFetch },
        credentials: { botToken: "xoxb-test" },
      }),
      "channel:slack",
    );
    const otherChannel = stampSlackChannel(slackChannel({}), "channel:other");
    const beforeAttach = vi.fn();
    let allow = false;

    const dynamicTool = slackAttachFilesTool(channel, {
      enabled: () => allow,
      beforeAttach,
    });
    const evaluate = dynamicEvaluate(dynamicTool);

    const wrongChannel = await evaluate({
      channel: {
        kind: "channel:other",
        channel: otherChannel,
        metadata: { channelId: "C01", threadTs: "1.1" },
      },
    } as never);
    expect(wrongChannel).toBeNull();

    const blockedByEnabled = await evaluate({
      channel: { kind: "channel:slack", metadata: { channelId: "C01", threadTs: "1.1" } },
    } as never);
    expect(blockedByEnabled).toBeNull();

    allow = true;
    const missingThread = await evaluate({
      channel: { kind: "channel:slack", metadata: { channelId: "C01", threadTs: null } },
    } as never);
    expect(missingThread).toBeNull();

    const resolved = (await evaluate({
      channel: { kind: "channel:slack", metadata: { channelId: "C01", threadTs: "1.1" } },
    } as never)) as ToolDefinition<
      {
        readonly files: readonly {
          readonly path: string;
          readonly filename?: string;
          readonly alt_text?: string;
        }[];
      },
      | { readonly success: true; readonly attached: readonly string[] }
      | { readonly success: false; readonly error: string }
    > | null;
    expect(resolved).not.toBeNull();
    if (!resolved) return;

    expect(resolved.availableInSubagents).toBe(false);
    const label = resolved.label;
    expect(
      label &&
        typeof label === "object" &&
        label.complete?.({ files: [] }, { success: true, attached: ["a.txt"] }),
    ).toBe("Attached files");
    expect(
      label &&
        typeof label === "object" &&
        label.complete?.({ files: [] }, { success: false, error: "could not confirm delivery" }),
    ).toBe("Could not confirm attachment");
    expect(
      label &&
        typeof label === "object" &&
        label.complete?.({ files: [] }, { success: false, error: "The files were not attached." }),
    ).toBe("Could not attach files");

    const sandbox = createFakeSandbox({ "a.txt": "hello" });
    const ctx = createChannelContext(channel, { channelId: "C01", threadTs: "1.1" }, sandbox);
    await expect(resolved.execute({ files: [{ path: "a.txt" }] }, ctx as never)).resolves.toEqual({
      success: true,
      attached: ["a.txt"],
    });
    expect(beforeAttach).toHaveBeenCalledTimes(2);
  });
});
