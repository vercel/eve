import { describe, expect, it, vi } from "vitest";

import { listResendDomains } from "./management.js";

describe("listResendDomains", () => {
  it("returns lowercased domain names for a full-access key", async () => {
    const fetch = vi.fn(async () => Response.json({ data: [{ name: "Acme.com" }] }));

    await expect(listResendDomains("re_key", undefined, { fetch })).resolves.toEqual(["acme.com"]);
    expect(fetch).toHaveBeenCalledWith(
      "https://api.resend.com/domains",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer re_key" }),
      }),
    );
  });

  it("explains that a sending-only key cannot manage webhooks", async () => {
    const fetch = vi.fn(async () => Response.json({ name: "restricted_api_key" }, { status: 401 }));

    await expect(listResendDomains("re_key", undefined, { fetch })).rejects.toThrow(/Full access/);
  });
});
