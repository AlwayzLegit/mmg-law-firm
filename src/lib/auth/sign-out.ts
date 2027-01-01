"use server";

import { redirect } from "next/navigation";

import { logAudit } from "@/lib/audit";
import { getSessionUser, signOut } from "@/lib/auth/session";

/**
 * Server-side sign-out. Running on the server (not the browser client) means
 * the session cookie writer clears the auth cookies for certain, then we
 * redirect to /login. This is more reliable than a client-only signOut, which
 * can leave the server-rendered session cookie in place. The session facade
 * ends the Supabase or the Better Auth session, whichever is active.
 *
 * The sign-out is written to the audit log. Who it was is read first, while the
 * session still exists; if that read fails, the sign-out goes ahead unlogged.
 */
export async function signOutAction() {
  const user = await getSessionUser().catch(() => null);
  await signOut();
  if (user) {
    logAudit({
      actor_id: user.id,
      entity: "admin_profiles",
      entity_id: user.id,
      action: "sign_out",
    });
  }
  redirect("/login");
}
