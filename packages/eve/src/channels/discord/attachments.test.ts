import { describe, expect, it, vi } from "vitest";

import { createDiscordFetchFile, discordCommandContent } from "./attachments.js";

const OVER_LIMIT = 25 * 1024 * 1024 + 1;
const CDN_URL = "https://cdn.discordapp.com/attachments/C1/A1/report.pdf?ex=signed";

describe("discord attachments", () => {
  it("notes a file Discord reports as over the upload limit without downloading it", () => {
    expect(
      discordCommandContent("", [
        {
          contentType: "application/pdf",
          filename: "report.pdf",
          id: "A1",
          size: OVER_LIMIT,
          url: CDN_URL,
        },
      ]),
    ).toEqual([
      {
        text: "Attachment report.pdf was not retrieved: it is over the upload limit.",
        type: "text",
      },
    ]);
  });

  it("stops a download that turns out larger than the upload limit", async () => {
    const fetchFile = createDiscordFetchFile(async () => new Response(new Uint8Array(OVER_LIMIT)));
    await expect(fetchFile(CDN_URL)).rejects.toThrow("it is over the 25 MB upload limit.");
  });

  it.each([
    "https://cdn.discordapp.com:8443/attachments/C1/A1/report.pdf",
    "https://user@cdn.discordapp.com/attachments/C1/A1/report.pdf",
    "https://user:pass@media.discordapp.net/attachments/C1/A1/report.pdf",
    "http://cdn.discordapp.com/attachments/C1/A1/report.pdf",
  ])("rejects disallowed Discord attachment URL %s before fetching", async (url) => {
    const fetchMock = vi.fn<typeof fetch>();
    const fetchFile = createDiscordFetchFile(fetchMock);
    await expect(fetchFile(url)).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches valid Discord CDN URLs with redirect error and a timeout signal", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(Buffer.from("ok"), { headers: { "content-type": "text/plain" } }),
    );
    const fetchFile = createDiscordFetchFile(fetchMock);

    const result = await fetchFile(CDN_URL);
    expect(result?.bytes.toString("utf8")).toBe("ok");
    expect(fetchMock).toHaveBeenCalledWith(CDN_URL, {
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
  });
});
