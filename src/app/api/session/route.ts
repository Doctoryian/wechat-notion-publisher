import { type NextRequest, NextResponse } from "next/server";
import { isDesktopProduct } from "@/lib/desktop-mode";
import { isDesktopCredentialsOnly, isIsolatedTestMode } from "@/lib/env-isolation";
import { getOrCreateCsrfToken, validateLocalRequest } from "@/lib/security";

export async function GET(req: NextRequest) {
  const err = validateLocalRequest(req, false);
  if (err) return err;
  return NextResponse.json({
    csrfToken: getOrCreateCsrfToken(),
    isolatedTestMode: isIsolatedTestMode(),
    desktopCredentialsOnly: isDesktopCredentialsOnly(),
    desktopProduct: isDesktopProduct(),
  });
}
