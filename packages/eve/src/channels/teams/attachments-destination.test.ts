import { beforeEach, describe, expect, it, vi } from "vitest";

import { createTeamsFetchFile, normalizeTeamsFilesPolicy } from "#channels/teams/attachments.js";
import { requestPublicDestination, UnsafeDestinationError } from "#execution/public-destination.js";

vi.mock("#execution/public-destination.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/public-destination.js")>()),
  requestPublicDestination: vi.fn(),
}));

const requestPublicDestinationMock = vi.mocked(requestPublicDestination);

describe("createTeamsFetchFile default DNS-pinned transport", () => {
  beforeEach(() => {
    requestPublicDestinationMock.mockReset();
  });

  it("routes default production fetches through requestPublicDestination with allowLoopback false", async () => {
    requestPublicDestinationMock.mockResolvedValueOnce(
      new Response(Buffer.from("png-bytes"), {
        headers: { "content-type": "image/png" },
        status: 200,
      }),
    );

    const fetchFile = createTeamsFetchFile(
      normalizeTeamsFilesPolicy({
        allowedHosts: ["files.example.com"],
        uploadPolicy: { maxBytes: 4096 },
      }),
    );
    const result = await fetchFile("https://files.example.com/chart.png");

    expect(result?.bytes.toString("utf8")).toBe("png-bytes");
    expect(requestPublicDestinationMock).toHaveBeenCalledWith(
      new URL("https://files.example.com/chart.png"),
      { allowLoopback: false },
      expect.objectContaining({
        maxResponseSize: 4096,
        redirect: "manual",
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("wraps DNS-rebinding UnsafeDestinationError in an attachment error", async () => {
    requestPublicDestinationMock.mockRejectedValueOnce(new UnsafeDestinationError());

    const fetchFile = createTeamsFetchFile(normalizeTeamsFilesPolicy({ allowedHosts: "*" }));

    await expect(fetchFile("https://rebind.example.com/secret.png")).rejects.toThrow("not allowed");
  });
});
