import { NextResponse, type NextRequest } from "next/server";
import { isAuthorized } from "./lib/auth-mode";
import { PASSWORD_SESSION_COOKIE_NAME } from "./lib/password-auth";

export function proxy(request: NextRequest) {
  const routerHost = process.env.VERCEL_URL;
  const forwardedHost = request.headers.get("x-forwarded-host");
  if (process.env.__VERCEL_DEV_RUNNING === "1" && routerHost && forwardedHost !== routerHost) {
    const target = request.nextUrl.clone();
    target.protocol = "http:";
    target.host = routerHost;
    return NextResponse.redirect(target);
  }

  if (isAuthorized(request.cookies.get(PASSWORD_SESSION_COOKIE_NAME)?.value)) {
    return NextResponse.next();
  }

  if (request.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const loginUrl = request.nextUrl.clone();
  loginUrl.pathname = "/login";
  loginUrl.search = "";
  loginUrl.searchParams.set("next", request.nextUrl.pathname);
  return NextResponse.redirect(loginUrl);
}

export const config = {
  matcher: [
    "/((?!login(?:/|$|\\.rsc$|\\.segments/)|_next/static/|_next/image(?:/|$)|favicon\\.ico$|icon\\.svg$|apple-icon).*)",
  ],
};
