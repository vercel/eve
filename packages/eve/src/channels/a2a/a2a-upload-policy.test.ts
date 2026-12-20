import type { UserContent } from "ai";
import { describe, expect, it, vi } from "vitest";

import { isCompiledChannel } from "#channel/compiled-channel.js";
import { a2aChannel } from "#channels/a2a/index.js";
import { none } from "#channels/auth.js";
import { stageAttachmentsToSandbox } from "#execution/attachments/staging.js";
import { requestPublicUrl } from "#execution/web-fetch/request.js";
import { runWithActiveSessionContext } from "#testing/active-session-context.js";
import { pngBytes } from "#testing/channel-fixtures/media-fixtures.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";

vi.mock("#execution/web-fetch/request.js", () => ({ requestPublicUrl: vi.fn() }));

describe("a2aChannel upload policy at staging", () => {
  it("caps URL downloads at maxBytes and refuses bytes whose real type the policy excludes", async () => {
    vi.mocked(requestPublicUrl).mockResolvedValueOnce(
      new Response(Buffer.alloc(65, 0x41), { headers: { "content-type": "image/png" } }),
    );
    const channel = a2aChannel({
      auth: none(),
      uploadPolicy: { allowedMediaTypes: ["image/*"], maxBytes: 64 },
    });
    if (!isCompiledChannel(channel)) throw new Error("Expected a compiled channel.");
    const sandbox = mockSandbox({ id: "sbx_a2a_policy" });
    const content: UserContent = [
      {
        data: "https://example.com/big.png",
        filename: "big.png",
        mediaType: "image/png",
        type: "file",
      },
      {
        data: Buffer.from("%PDF-1.7\n%\u00e2\u00e3\n", "latin1"),
        filename: "scan.png",
        mediaType: "image/png",
        type: "file",
      },
      { data: pngBytes(1, 1), filename: "dot.png", mediaType: "image/png", type: "file" },
    ];

    const staged = (await runWithActiveSessionContext(
      {
        channel: channel.adapter,
        sandbox: sandbox.access,
        sessionId: "session_test",
        turn: { id: "turn_test_001", sequence: 1 },
      },
      (ctx) => stageAttachmentsToSandbox(content, ctx),
    )) as Exclude<UserContent, string>;

    expect(vi.mocked(requestPublicUrl)).toHaveBeenCalledWith(
      "https://example.com/big.png",
      expect.objectContaining({ maxResponseSize: 64 }),
    );
    expect(staged.slice(0, 2)).toEqual([
      expect.objectContaining({ text: expect.stringContaining("big.png was not accepted") }),
      expect.objectContaining({ text: expect.stringContaining("scan.png was not accepted") }),
    ]);
    expect(sandbox.writes).toHaveLength(1);
  });
});
