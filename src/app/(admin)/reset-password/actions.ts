"use server";

import { cookies } from "next/headers";

import { authProvider } from "@/lib/auth/provider";
import { RESET_COOKIE, savedResetCookie } from "@/lib/auth/reset-cookie";
import { readNewPassword } from "@/lib/auth/new-password";
import { savePasswordWithTicket, signOut } from "@/lib/auth/session";
import { logAudit } from "@/lib/audit";
import { getServiceSupabase } from "@/lib/supabase/admin";

/**
 * Save the password chosen on /reset-password (Better Auth). The reset ticket in the cookie says
 * whose it is: no session is needed, and none is opened. The admin signs in with the new password
 * afterwards.
 */
export async function saveResetPassword(
  formData: FormData,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const expired = {
    ok: false as const,
    error: "This reset has expired. Ask for a new link on the sign-in page.",
  };
  if (authProvider() !== "better-auth") return expired;

  const jar = await cookies();
  const ticket = jar.get(RESET_COOKIE)?.value;
  if (!ticket) return expired;

  // Checked first: a typing mistake must not use the ticket up.
  const chosen = readNewPassword(formData);
  if (!chosen.ok) return chosen;

  const saved = await savePasswordWithTicket(ticket, chosen.password);
  if (!saved.ok) return expired;
  jar.set(savedResetCookie());
  // This browser may still hold a session, of this admin or another: the sign-in page comes next.
  await signOut();

  // An invited admin who got here through "Forgot password" has finished setting up.
  await getServiceSupabase()
    .from("admin_profiles")
    .update({ password_set: true })
    .eq("user_id", saved.userId);
  logAudit({
    actor_id: saved.userId,
    entity: "admin_profiles",
    entity_id: saved.userId,
    action: "set_password",
    diff: { via: "reset_link" },
  });
  return { ok: true };
}
