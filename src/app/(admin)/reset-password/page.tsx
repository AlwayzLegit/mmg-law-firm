import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { connection } from "next/server";

import AuthCard from "@/components/admin/auth-card";
import PasswordForm from "@/components/admin/password-form";
import { authProvider } from "@/lib/auth/provider";
import { RESET_COOKIE, RESET_SAVED } from "@/lib/auth/reset-cookie";
import { getSessionUser, resetTicketIsLive } from "@/lib/auth/session";
import { isSupabaseConfigured } from "@/lib/supabase/server";

import { saveResetPassword } from "./actions";

export const metadata = {
  title: "Choose a new password",
  robots: { index: false, follow: false },
};

/**
 * Landing page for the password-reset email. /auth/callback has already
 * verified the recovery link; here they choose the new password and are sent
 * to /login to sign in with it.
 *
 * On Better Auth the link opened no session, only a reset ticket in a cookie
 * (src/lib/auth/reset-cookie.ts), and a session does not open this page: a
 * change of password belongs in Settings, where the current one is asked for.
 *
 * Reached without a ticket (link expired, opened twice, typed by hand) it
 * sends them back to /login with the "link expired" notice.
 */
export default async function ResetPasswordPage() {
  // Per request, never prerendered: the build has no AUTH_PROVIDER, so a
  // prerender would freeze the first redirect below as a static 307 (OPS-495).
  await connection();
  const betterAuth = authProvider() === "better-auth";
  if (!betterAuth && !isSupabaseConfigured()) redirect("/login");
  if (betterAuth) {
    const ticket = (await cookies()).get(RESET_COOKIE)?.value;
    if (ticket === RESET_SAVED) redirect("/login?reset=1");
    if (!ticket || !(await resetTicketIsLive(ticket))) redirect("/login?error=auth-failed");
  } else if (!(await getSessionUser())) {
    redirect("/login?error=auth-failed");
  }

  return (
    <AuthCard
      title="Choose a new password"
      subtitle="Your old password stops working as soon as you save the new one."
    >
      <PasswordForm
        idPrefix="reset"
        className="mt-6 grid gap-3"
        submitLabel="Save new password"
        redirectTo="/login?reset=1"
        {...(betterAuth ? { action: saveResetPassword } : { signOutAfter: true })}
      />
    </AuthCard>
  );
}
