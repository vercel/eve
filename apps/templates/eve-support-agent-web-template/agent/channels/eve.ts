import { localDev, vercelOidc, type AuthFn } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";

import { getPasswordSubjectFromHeaders } from "../../apps/web/lib/password-auth.js";

function isCrossSiteRequest(request: Request): boolean {
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return true;
  }
  const origin = request.headers.get("origin");
  if (origin) {
    const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
    try {
      if (!host || new URL(origin).host !== host) return true;
    } catch {
      return true;
    }
  }
  return false;
}

const passwordAuth: AuthFn<Request> = async (request) => {
  if (isCrossSiteRequest(request)) return null;
  const subject = getPasswordSubjectFromHeaders(request.headers);
  if (!subject) return null;

  return {
    attributes: { name: "Customer" },
    authenticator: "password",
    issuer: "eve-support-agent-web",
    principalId: subject,
    principalType: "user",
    subject,
  };
};

export default eveChannel({
  auth: [passwordAuth, vercelOidc(), localDev()],
  uploadPolicy: "disabled",
});
