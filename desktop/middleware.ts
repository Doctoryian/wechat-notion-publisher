import { type NextRequest } from "next/server";
import { desktopRequestPolicy } from "@/lib/desktop-request-policy";

export function middleware(request: NextRequest) {
  return desktopRequestPolicy(request);
}

export const config = { matcher: "/api/:path*" };
