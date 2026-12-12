import { describe, expect, it, vi } from "vitest";

import { listResendDomains } from "./management.js";

describe("listResendDomains", () => {
  it("paginates domains and reads sending and receiving capabilities", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          data: [
            {
              id: "dom_1",
              name: "Acme.com",
              status: "verified",
              capabilities: { sending: "enabled", receiving: "enabled" },
            },
          ],
          has_more: true,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: [
            {
              id: "dom_2",
              name: "SendOnly.com",
              status: "verified",
              capabilities: { sending: "enabled", receiving: "disabled" },
            },
          ],
          has_more: false,
        }),
      );

    await expect(listResendDomains("re_key", undefined, { fetch })).resolves.toEqual([
      { name: "acme.com", status: "verified", sending: true, receiving: true },
      { name: "sendonly.com", status: "verified", sending: true, receiving: false },
    ]);
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      "https://api.resend.com/domains?limit=100",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer re_key" }),
      }),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      "https://api.resend.com/domains?limit=100&after=dom_1",
      expect.anything(),
    );
  });

  it("explains that a sending-only or invalid key is rejected (401 and 400)", async () => {
    const restricted = vi.fn(async () =>
      Response.json({ name: "restricted_api_key" }, { status: 401 }),
    );
    await expect(listResendDomains("re_key", undefined, { fetch: restricted })).rejects.toThrow(
      /Full access/,
    );

    const invalid = vi.fn(async () =>
      Response.json(
        { statusCode: 400, message: "API key is invalid", name: "validation_error" },
        { status: 400 },
      ),
    );
    await expect(listResendDomains("bad_key", undefined, { fetch: invalid })).rejects.toThrow(
      /API key is invalid.*Full access/,
    );
  });
});
