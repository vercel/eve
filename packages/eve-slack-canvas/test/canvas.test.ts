import assert from "node:assert/strict";
import test from "node:test";

import { loadSlackCanvas } from "../extension/lib/canvas.ts";

const fileUrl = "https://files.slack.com/files-pri/T123-F123/canvas";
const publicAccess = { channelId: "C123", allowPrivate: false };
const privateAccess = { channelId: "G123", allowPrivate: true };
const fileInfo = (url: string, extra: Record<string, unknown> = {}) =>
  Response.json({
    ok: true,
    file: {
      id: "F123",
      url_private: url,
      filetype: "canvas",
      is_public: true,
      channels: ["C123"],
      ...extra,
    },
  });
const html = (content: string) =>
  new Response(content, { headers: { "content-type": "text/html" } });

test("loads the configured canvas as text without including scripts or markup", async (t) => {
  const requests: Request[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    const request = new Request(url, init);
    requests.push(request);
    return request.url === fileUrl
      ? html("<h1>Guidance</h1><script>hidden</script><ul><li>Draft PRs &amp; ask first</li></ul>")
      : fileInfo(fileUrl);
  });

  assert.match(
    (await loadSlackCanvas("F123", "test-token", publicAccess)) ?? "",
    /^Guidance\s+- Draft PRs & ask first$/u,
  );
  assert.deepEqual(
    requests.map((request) => request.url),
    ["https://slack.com/api/files.info?file=F123", fileUrl],
  );
  for (const request of requests) {
    assert.equal(request.headers.get("authorization"), "Bearer test-token");
    assert.equal(request.redirect, "error");
  }
});

test("does not forward Slack credentials to an untrusted download host", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    fileInfo("https://files.slack.com.example.org/canvas"),
  );

  assert.equal(await loadSlackCanvas("F123", "test-token", publicAccess), null);
  assert.equal(fetch.mock.callCount(), 1);
});

test("does not download an ordinary Slack upload as canvas instructions", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    fileInfo(fileUrl, { filetype: "html" }),
  );

  assert.equal(await loadSlackCanvas("F123", "test-token", publicAccess), null);
  assert.equal(fetch.mock.callCount(), 1);
});

test("does not treat a non-HTML response for a canvas as instructions", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: URL) =>
    url.href === fileUrl ? new Response("<p>Not an HTML download</p>") : fileInfo(fileUrl),
  );

  assert.equal(await loadSlackCanvas("F123", "test-token", publicAccess), null);
});

test("drops an oversized download instead of injecting partial instructions", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: URL) =>
    url.href === fileUrl ? html(`<p>${"a".repeat(256 * 1024 + 1)}</p>`) : fileInfo(fileUrl),
  );

  assert.equal(await loadSlackCanvas("F123", "test-token", publicAccess), null);
});

test("refuses a private or differently shared canvas for a public channel without downloading it", async (t) => {
  const cases: readonly Record<string, unknown>[] = [
    { is_public: false, channels: [], groups: ["G123"] },
    { is_public: false, channels: ["C123"] },
    { is_public: undefined, channels: ["C123"] },
    { is_public: true, channels: ["C999"] },
    { is_public: true, channels: [], shares: { public: { C123: [] } } },
  ];

  for (const extra of cases) {
    const fetch = t.mock.method(globalThis, "fetch", async () => fileInfo(fileUrl, extra));
    assert.equal(await loadSlackCanvas("F123", "test-token", publicAccess), null);
    assert.equal(fetch.mock.callCount(), 1);
  }
});

test("loads a public canvas shared through shares.public for the mapped channel", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: URL) =>
    url.href === fileUrl
      ? html("<p>Public guidance</p>")
      : fileInfo(fileUrl, { channels: [], shares: { public: { C123: [{ ts: "1.0" }] } } }),
  );

  assert.equal(await loadSlackCanvas("F123", "test-token", publicAccess), "Public guidance");
});

test("loads a privately shared canvas only when private channel access is allowed for that channel", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: URL) =>
    url.href === fileUrl
      ? html("<p>Private team runbook</p>")
      : fileInfo(fileUrl, {
          is_public: false,
          channels: [],
          shares: { private: { G123: [{ ts: "1.0" }] } },
        }),
  );

  assert.equal(await loadSlackCanvas("F123", "test-token", privateAccess), "Private team runbook");
  assert.equal(
    await loadSlackCanvas("F123", "test-token", { channelId: "G123", allowPrivate: false }),
    null,
  );
  assert.equal(
    await loadSlackCanvas("F123", "test-token", { channelId: "G999", allowPrivate: true }),
    null,
  );
});
