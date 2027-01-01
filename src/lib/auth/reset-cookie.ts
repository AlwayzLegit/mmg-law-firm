import { LINK_TTL_SECONDS, RESET_TICKET } from "@/lib/auth/links";

/**
 * The cookie that carries a reset ticket from /auth/callback to /reset-password (Better Auth).
 * Not named like the session cookies (session-cookies.ts), because it is not one. SameSite is Lax,
 * not Strict: the browser arrives from a mail app, and a Strict cookie would not survive the
 * redirect from the link to the page.
 */
export const RESET_COOKIE = "mmg-reset";
const RESET_PATH = "/reset-password";

export function resetCookie(ticket: string) {
  return {
    name: RESET_COOKIE,
    value: ticket,
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: RESET_PATH,
    maxAge: LINK_TTL_SECONDS[RESET_TICKET],
  };
}

/**
 * What the cookie holds once the password is saved. Next renders the page again with the answer of
 * the save, and the ticket is spent by then: this tells the page to go on to the sign-in page
 * instead of saying the link has expired. Gone after a minute.
 */
export const RESET_SAVED = "saved";
export function savedResetCookie() {
  return { ...resetCookie(RESET_SAVED), maxAge: 60 };
}
