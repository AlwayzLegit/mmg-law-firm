import { NextResponse, type NextRequest } from "next/server";
import type { EmailOtpType } from "@supabase/supabase-js";

import { isLinkType } from "@/lib/auth/links";
import { safeNextPath } from "@/lib/auth/safe-next";
import { authProvider } from "@/lib/auth/provider";
import { resetCookie } from "@/lib/auth/reset-cookie";
import { openBetterReset, verifyBetterLinkUser } from "@/lib/auth/session";
import { logAudit } from "@/lib/audit";
import { linkUsedAudit } from "@/lib/auth/signin-link";
import { getServerSupabase } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Link types this callback accepts. With Supabase all are `token_hash` links
// produced by `auth.admin.generateLink` (invite, magiclink for re-invites,
// recovery for password resets) and sent through Resend. They are verified with
// `verifyOtp`, which needs no prior browser state, so they work from any
// device or mail app. With Better Auth (OPS-365) the links carry `token`, a
// one-time token stored hashed in D1 (src/lib/auth/links.ts), and are redeemed
// through the session facade, with the same property. A fourth type, `signin`
// (OPS-813, "Email me a sign-in link" on /login), exists on the Better Auth
// path only: a Supabase link of that type is refused. A Better Auth reset link
// opens no session: it is exchanged for a ticket in an HttpOnly cookie that only
// /reset-password reads, so nothing else opens until a new password is saved.
const OTP_TYPES = new Set<EmailOtpType>(["invite", "magiclink", "recovery"]);

export async function GET(request: NextRequest) {
  const url = request.nextUrl.clone();
  const better = authProvider() === "better-auth";
  const tokenHash = url.searchParams.get(better ? "token" : "token_hash");
  const type = url.searchParams.get("type");
  const next = url.searchParams.get("next") ?? "/admin";

  const typeKnown = better
    ? isLinkType(type)
    : OTP_TYPES.has(type as EmailOtpType);
  if (!tokenHash || !type || !typeKnown) {
    url.pathname = "/login";
    url.search = "?error=missing-code";
    return NextResponse.redirect(url);
  }

  let verified: boolean;
  if (better && type === "recovery") {
    const reset = await openBetterReset(tokenHash);
    if (reset) {
      logAudit(linkUsedAudit(reset.userId, type));
      const res = NextResponse.redirect(new URL("/reset-password", url.origin));
      res.cookies.set(resetCookie(reset.ticket));
      return res;
    }
    verified = false;
  } else if (better) {
    const userId =
      isLinkType(type) && type !== "recovery"
        ? await verifyBetterLinkUser(tokenHash, type)
        : null;
    verified = userId !== null;
    // A used link is written to the audit log (never the token), OPS-813.
    if (userId && isLinkType(type)) {
      logAudit(linkUsedAudit(userId, type));
    }
  } else {
    const supabase = await getServerSupabase();
    const { error } = await supabase.auth.verifyOtp({
      token_hash: tokenHash,
      type: type as EmailOtpType,
    });
    verified = !error;
  }
  if (!verified) {
    // A refused sign-in link gets its own message: the login page offers a new
    // link there, since an admin who signs in by link may have no password to
    // reset. The type comes from the address itself, so this says nothing about
    // whether an account exists.
    url.pathname = "/login";
    url.search =
      better && type === "signin"
        ? "?error=signin-link"
        : "?error=auth-failed";
    return NextResponse.redirect(url);
  }

  // Keep the destination on this site. Our links set `next` to /onboarding
  // (invite) or /reset-password (recovery); parse it rather than assigning
  // pathname so a query string survives.
  // safeNextPath (MMG-L3) also refuses a backslash or a control character,
  // which the URL parser would turn into a second slash and another host.
  const dest = new URL(safeNextPath(next), url.origin);
  return NextResponse.redirect(dest);
}
