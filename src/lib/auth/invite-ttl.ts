import { INVITE_TTL_HOURS } from "@/lib/auth/links";

/**
 * How long an invite link lives, as the words the invite email and the settings page use (OPS-813).
 * Better Auth: 72 hours (src/lib/auth/links.ts). Supabase: the project's one hour OTP expiry.
 */
export function inviteLifetimeText(betterAuth: boolean): string {
  return betterAuth ? `${INVITE_TTL_HOURS} hours` : "one hour";
}
