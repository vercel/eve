import { posix } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { isCompiledChannel, setChannelInstrumentationKind } from "#channel/compiled-channel.js";
import { withLiveChannelState } from "#channel/live-channel-state.js";
import { attachSlackFiles, slackAttachFilesTool } from "#channels/slack/attach-files.js";
import { slackChannel } from "#channels/slack/slackChannel.js";
import type { SlackChannel, SlackChannelState } from "#channels/slack/types.js";
import { dynamicEvaluate } from "#dynamic/definition.js";
import type { SandboxSession } from "#shared/sandbox-session.js";
import type { ToolDefinition } from "#tools/definition.js";

afterEach(() => {
  vi.useRealTimers();
});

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
    readonly stdoutOverride?: (target: string) => string | undefined;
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
      const quoted = [...command.matchAll(/realpath -e -z -- '((?:[^']|'\\'')*)'/gu)].map((m) =>
        (m[1] ?? "").replaceAll("'\\''", "'"),
      );
      const target = quoted[1] ?? "";
      const overridden = options.stdoutOverride?.(target);
      if (overridden !== undefined) {
        return { exitCode: 0, stdout: overridden, stderr: "" };
      }
      const canonical = symlinks[target] ?? target;
      if (directories.has(canonical)) return { exitCode: 12, stdout: "", stderr: "" };
      if (!encoded.has(canonical)) return { exitCode: 11, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: `${root}\0${canonical}\0`, stderr: "" };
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
  readonly getPermalink?: (params: URLSearchParams) => Record<string, unknown>;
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

    if (url.endsWith("/chat.getPermalink")) {
      const params = new URLSearchParams(bodyText ?? "");
      const payload = handlers.getPermalink?.(params) ?? { ok: true };
      return Response.json(payload);
    }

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

    const result = await attachSlackFiles(ctx, channel, [
      { path: "outputs/report.csv", filename: "Q4 Report" },
      { path: "/workspace/chart.png", altText: "Latency chart" },
    ]);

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
    const { calls, mockFetch } = createMockSlackFetch({
      getPermalink: () => ({ ok: false, error: "message_not_found" }),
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

    const topLevel = await attachSlackFiles(
      createChannelContext(
        channel,
        { channelId: "C_CODE", codeChannel: true, threadTs: null },
        sandbox,
      ),
      channel,
      [{ path: "a.txt" }],
    );
    expect(topLevel).toEqual({ success: true, attached: ["a.txt"] });
    expect(completeBodies[0]?.get("thread_ts")).toBeNull();

    const threaded = await attachSlackFiles(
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
    );
    expect(threaded).toEqual({ success: true, attached: ["a.txt"] });
    expect(completeBodies[1]?.get("thread_ts")).toBe("1700000000.000999");
    expect(calls.filter((c) => c.url.endsWith("/chat.getPermalink"))).toHaveLength(0);
  });

  it("refuses to share files when a normal thread root was deleted before posting, but allows tombstoned threads after posting", async () => {
    const sandbox = createFakeSandbox({ "a.txt": "hello" });
    const gone = createMockSlackFetch({
      getPermalink: () => ({ ok: false, error: "message_not_found" }),
    });
    const channel = slackChannel({
      api: { apiBaseUrl: "https://slack-test.local/api/", fetch: gone.mockFetch },
      credentials: { botToken: "xoxb-test" },
    });

    await expect(
      attachSlackFiles(
        createChannelContext(channel, { channelId: "C01", threadTs: "1700000000.000100" }, sandbox),
        channel,
        [{ path: "a.txt" }],
      ),
    ).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("message_not_found"),
    });
    expect(gone.calls.map((c) => c.url.split("/").at(-1))).toEqual(["chat.getPermalink"]);

    await expect(
      attachSlackFiles(
        createChannelContext(
          channel,
          { channelId: "C01", threadTs: "1700000000.000100", postedInThread: true },
          sandbox,
        ),
        channel,
        [{ path: "a.txt" }],
      ),
    ).resolves.toEqual({ success: true, attached: ["a.txt"] });
    expect(gone.calls.filter((c) => c.url.endsWith("/chat.getPermalink"))).toHaveLength(1);
  });

  it("rechecks the thread root right before files.completeUploadExternal when deleted during byte upload", async () => {
    const sandbox = createFakeSandbox({ "a.txt": "hello" });
    let rootDeleted = false;
    const midUpload = createMockSlackFetch({
      getPermalink: () => (rootDeleted ? { ok: false, error: "message_not_found" } : { ok: true }),
      upload() {
        rootDeleted = true;
        return new Response("OK", { status: 200 });
      },
    });
    const channel = slackChannel({
      api: { apiBaseUrl: "https://slack-test.local/api/", fetch: midUpload.mockFetch },
      credentials: { botToken: "xoxb-test" },
    });

    await expect(
      attachSlackFiles(
        createChannelContext(channel, { channelId: "C01", threadTs: "1700000000.000100" }, sandbox),
        channel,
        [{ path: "a.txt" }],
      ),
    ).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("message_not_found"),
    });
    expect(midUpload.calls.map((c) => c.url.split("/").at(-1))).toEqual([
      "chat.getPermalink",
      "files.getUploadURLExternal",
      "F_1",
      "chat.getPermalink",
    ]);
  });

  it("updates live Slack channel postedInThread and typing state only after delivery is confirmed", async () => {
    const sandbox = createFakeSandbox({ "a.txt": "hello" });
    let confirmDelivery = false;
    let rootDeleted = false;
    const mock = createMockSlackFetch({
      getPermalink: () => (rootDeleted ? { ok: false, error: "message_not_found" } : { ok: true }),
      replies: () =>
        confirmDelivery
          ? { ok: true, messages: [{ files: [{ id: "F_2" }, { id: "F_3" }] }] }
          : { ok: false, error: "missing_scope" },
    });
    const channel = stampSlackChannel(
      slackChannel({
        api: { apiBaseUrl: "https://slack-test.local/api/", fetch: mock.mockFetch },
        credentials: { botToken: "xoxb-test" },
      }),
      "channel:slack",
    );
    const state: SlackChannelState = {
      channelId: "C01",
      teamId: "T01",
      threadStatus: { atMs: Date.now(), text: "Attaching files" },
      threadTs: "1700000000.000100",
    };
    const persist = vi.fn();
    const ctx = createChannelContext(
      channel,
      { channelId: "C01", threadTs: "1700000000.000100" },
      sandbox,
    );
    withLiveChannelState(ctx.channel, {
      getState: () => state,
      persist,
    });

    const unconfirmed = await attachSlackFiles(ctx, channel, [{ path: "a.txt" }]);
    expect(unconfirmed.success).toBe(false);
    expect(state.postedInThread).toBeUndefined();
    expect(persist).not.toHaveBeenCalled();

    confirmDelivery = true;
    const confirmed = await attachSlackFiles(ctx, channel, [{ path: "a.txt" }]);
    expect(confirmed).toEqual({ success: true, attached: ["a.txt"] });
    expect(state.postedInThread).toBe(true);
    expect(state.threadStatus?.cleared).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);

    rootDeleted = true;
    const permalinksBefore = mock.calls.filter((c) => c.url.endsWith("/chat.getPermalink")).length;
    const afterRootDelete = await attachSlackFiles(ctx, channel, [{ path: "a.txt" }]);
    expect(afterRootDelete).toEqual({ success: true, attached: ["a.txt"] });
    expect(mock.calls.filter((c) => c.url.endsWith("/chat.getPermalink")).length).toBe(
      permalinksBefore,
    );
  });

  it("blocks outside-workspace paths, symlink escapes, newline/stdout spoofing, directories, empty/oversized files, bidi names, and non-image altText", async () => {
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
        "real\nfoo": "benign-newline-file",
        "/etc/passwd": "root:x:0:0",
      },
      {
        symlinks: {
          "/workspace/escape.txt": "/etc/passwd",
          "/workspace/real": "/etc/passwd",
          "/workspace/newline-link.txt": "/workspace/real\nfoo",
        },
        directories: ["/workspace/subdir"],
      },
    );
    const ctx = createChannelContext(
      channel,
      { channelId: "C01", threadTs: "1700000000.000100" },
      sandbox,
    );

    await expect(attachSlackFiles(ctx, channel, [{ path: "/etc/passwd" }])).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("outside the sandbox"),
    });

    await expect(attachSlackFiles(ctx, channel, [{ path: "escape.txt" }])).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("outside the sandbox"),
    });

    const spoofedRootSandbox = createFakeSandbox(
      { "note.txt": "safe", "/etc/passwd": "root:x:0:0" },
      { stdoutOverride: () => "/\0/etc/passwd\0" },
    );
    await expect(
      attachSlackFiles(
        createChannelContext(
          channel,
          { channelId: "C01", threadTs: "1700000000.000100" },
          spoofedRootSandbox,
        ),
        channel,
        [{ path: "note.txt" }],
      ),
    ).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("outside the sandbox"),
    });

    const extraStdoutSandbox = createFakeSandbox(
      { "note.txt": "safe", "/etc/passwd": "root:x:0:0" },
      { stdoutOverride: () => "/workspace\0/workspace/note.txt\0extra" },
    );
    await expect(
      attachSlackFiles(
        createChannelContext(
          channel,
          { channelId: "C01", threadTs: "1700000000.000100" },
          extraStdoutSandbox,
        ),
        channel,
        [{ path: "note.txt" }],
      ),
    ).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("outside the sandbox"),
    });

    const lossyUtf8TargetSandbox = createFakeSandbox(
      { "note.txt": "safe", "bad\uFFFDname": "leaked-outside-file" },
      { stdoutOverride: () => "/workspace\0/workspace/bad\uFFFDname\0" },
    );
    await expect(
      attachSlackFiles(
        createChannelContext(
          channel,
          { channelId: "C01", threadTs: "1700000000.000100" },
          lossyUtf8TargetSandbox,
        ),
        channel,
        [{ path: "note.txt" }],
      ),
    ).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("outside the sandbox"),
    });

    const lossyUtf8RootSandbox = createFakeSandbox(
      { "note.txt": "safe" },
      { stdoutOverride: () => "/workspace\uFFFD\0/workspace\uFFFD/note.txt\0" },
    );
    await expect(
      attachSlackFiles(
        createChannelContext(
          channel,
          { channelId: "C01", threadTs: "1700000000.000100" },
          lossyUtf8RootSandbox,
        ),
        channel,
        [{ path: "note.txt" }],
      ),
    ).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("outside the sandbox"),
    });

    await expect(attachSlackFiles(ctx, channel, [{ path: "subdir" }])).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("not a regular file"),
    });

    await expect(attachSlackFiles(ctx, channel, [{ path: "missing.txt" }])).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("not found"),
    });

    await expect(attachSlackFiles(ctx, channel, [{ path: "empty.txt" }])).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("empty"),
    });

    await expect(
      attachSlackFiles(ctx, channel, [{ path: "big.bin" }], { maxBytes: 10 }),
    ).resolves.toMatchObject({ success: false, error: expect.stringContaining("limit") });

    await expect(
      attachSlackFiles(ctx, channel, [{ path: "note.txt", filename: "bad\u202Ename.txt" }]),
    ).resolves.toMatchObject({ success: false, error: expect.stringContaining("usable filename") });

    await expect(
      attachSlackFiles(ctx, channel, [
        { path: "note.txt", filename: "fake.png", altText: "spoofed" },
      ]),
    ).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("alt_text is only for images"),
    });

    expect(calls).toHaveLength(0);

    const uploadedBytes: string[] = [];
    const newlineFetch = createMockSlackFetch({
      upload(_url, bytes) {
        uploadedBytes.push(new TextDecoder().decode(bytes));
        return new Response("OK", { status: 200 });
      },
    });
    const newlineChannel = slackChannel({
      api: { apiBaseUrl: "https://slack-test.local/api/", fetch: newlineFetch.mockFetch },
      credentials: { botToken: "xoxb-test" },
    });
    await expect(
      attachSlackFiles(
        createChannelContext(
          newlineChannel,
          { channelId: "C01", threadTs: "1700000000.000100" },
          sandbox,
        ),
        newlineChannel,
        [{ path: "newline-link.txt" }],
      ),
    ).resolves.toEqual({ success: true, attached: ["newline-link.txt"] });
    expect(uploadedBytes).toEqual(["benign-newline-file"]);
  });

  it("rejects untrusted upload URLs, retries transient replies errors, follows pagination, and reports uncertain completion", async () => {
    vi.useFakeTimers();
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
      attachSlackFiles(
        createChannelContext(
          untrustedChannel,
          { channelId: "C01", threadTs: "1700000000.000100" },
          sandbox,
        ),
        untrustedChannel,
        [{ path: "a.txt" }],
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
    const paginatedPromise = attachSlackFiles(
      createChannelContext(
        paginatedChannel,
        { channelId: "C01", threadTs: "1700000000.000100" },
        sandbox,
      ),
      paginatedChannel,
      [{ path: "a.txt" }],
    );
    await vi.runAllTimersAsync();
    await expect(paginatedPromise).resolves.toEqual({ success: true, attached: ["a.txt"] });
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
      attachSlackFiles(
        createChannelContext(
          permanentChannel,
          { channelId: "C01", threadTs: "1700000000.000100" },
          sandbox,
        ),
        permanentChannel,
        [{ path: "a.txt" }],
      ),
    ).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("could not confirm"),
    });
    expect(permanentPolls).toBe(1);
  });

  it("enforces explicit outbound limits independent of inbound uploadPolicy, uses fetch-only transport overrides, reconciles thrown completion calls, and aborts in-flight API requests", async () => {
    const sandbox = createFakeSandbox({ "a.txt": "hello world" });

    const seenUrls: string[] = [];
    const fetchOnly: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenUrls.push(url);
      if (url.endsWith("/chat.getPermalink")) {
        return Response.json({ ok: true });
      }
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

    await expect(attachSlackFiles(ctx, channel, [{ path: "a.txt" }])).resolves.toEqual({
      success: true,
      attached: ["a.txt"],
    });
    expect(seenUrls).toContain("https://files.slack.com/upload/v1/F_ONLY");

    await expect(
      attachSlackFiles(ctx, channel, [{ path: "a.txt" }], { maxBytes: 0 }),
    ).rejects.toThrow(RangeError);
    await expect(
      attachSlackFiles(ctx, channel, [{ path: "a.txt" }], { maxBytes: 26 * 1024 * 1024 }),
    ).rejects.toThrow(RangeError);
    expect(() => slackAttachFilesTool(channel, { maxFiles: 6 })).toThrow(RangeError);

    const controller = new AbortController();
    const enteredGrant = Promise.withResolvers<void>();
    let observedAbortInFetch = false;
    const hangingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/chat.getPermalink")) {
        return Response.json({ ok: true });
      }
      if (url.endsWith("/files.getUploadURLExternal")) {
        enteredGrant.resolve();
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            observedAbortInFetch = true;
            reject(signal.reason);
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              observedAbortInFetch = true;
              reject(signal.reason);
            },
            { once: true },
          );
        });
      }
      return new Response("not found", { status: 404 });
    };
    const abortChannel = slackChannel({
      api: { apiBaseUrl: "https://slack-test.local/api/", fetch: hangingFetch },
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

    const inFlight = attachSlackFiles(abortCtx, abortChannel, [{ path: "a.txt" }]);
    await enteredGrant.promise;
    controller.abort(new Error("turn cancelled"));
    await expect(inFlight).rejects.toThrow("turn cancelled");
    expect(observedAbortInFetch).toBe(true);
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

  it("formats sub-MiB byte caps accurately in both tool descriptions and size errors", async () => {
    const channel = stampSlackChannel(
      slackChannel({ credentials: { botToken: "xoxb-test" } }),
      "channel:slack",
    );
    const kibTool = await dynamicEvaluate(slackAttachFilesTool(channel, { maxBytes: 50_000 }))({
      channel: { kind: "channel:slack", metadata: { channelId: "C01", threadTs: "1.1" } },
    } as never);
    expect(kibTool).not.toBeNull();
    expect((kibTool as ToolDefinition).description).toContain("at most 48.8 KiB");
    expect((kibTool as ToolDefinition).description).not.toContain("0 MiB");

    const sandbox = createFakeSandbox({ "over.bin": new Uint8Array(50_001) });
    const ctx = createChannelContext(channel, { channelId: "C01", threadTs: "1.1" }, sandbox);
    await expect(
      (kibTool as ToolDefinition<any, any>).execute(
        { files: [{ path: "over.bin" }] },
        ctx as never,
      ),
    ).resolves.toEqual({
      success: false,
      error:
        "The files were not attached: they exceed the 48.8 KiB limit per call. Compress or split them first.",
    });

    const bytesTool = await dynamicEvaluate(slackAttachFilesTool(channel, { maxBytes: 500 }))({
      channel: { kind: "channel:slack", metadata: { channelId: "C01", threadTs: "1.1" } },
    } as never);
    expect((bytesTool as ToolDefinition).description).toContain("at most 500 bytes");
  });

  it("passes receiving appId from channel metadata into the botToken resolver during uploads", async () => {
    const tokenContexts: Array<{ readonly appId?: string; readonly teamId?: string }> = [];
    const { mockFetch } = createMockSlackFetch({});
    const channel = slackChannel({
      api: { apiBaseUrl: "https://slack-test.local/api/", fetch: mockFetch },
      credentials: {
        botToken: (ctx) => {
          tokenContexts.push(ctx);
          return `xoxb-${ctx.appId ?? "none"}`;
        },
      },
    });
    const sandbox = createFakeSandbox({ "note.txt": new TextEncoder().encode("hello") });
    const ctx = createChannelContext(
      channel,
      { appId: "A_UPLOAD", channelId: "C01", installationTeamId: "T01", threadTs: "1.1" },
      sandbox,
    );

    const result = await attachSlackFiles(ctx as never, channel, [{ path: "/workspace/note.txt" }]);
    expect(result).toEqual({ attached: ["note.txt"], success: true });
    expect(tokenContexts.length).toBeGreaterThan(0);
    expect(tokenContexts.every((c) => c.appId === "A_UPLOAD" && c.teamId === "T01")).toBe(true);
  });
});
