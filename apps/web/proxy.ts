import { type NextRequest, NextResponse } from "next/server";
import { checkHost, checkSameOrigin, rejectionResponse } from "@/lib/request-guard";

/** Host allowlist on every request; same-origin gate on /api, before any route (and its rate limiter). */
export function proxy(request: NextRequest) {
  const rejected =
    checkHost(request.headers) ??
    (request.nextUrl.pathname.startsWith("/api/")
      ? checkSameOrigin(
          request.method,
          request.nextUrl.pathname,
          request.headers,
          process.env,
          request.nextUrl.protocol,
        )
      : null);
  if (rejected) return rejectionResponse(rejected);
  return NextResponse.next();
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
