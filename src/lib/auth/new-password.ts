import { z } from "zod";

const NewPassword = z
  .string()
  .min(10, "Use at least 10 characters")
  .max(72, "Passwords can be at most 72 characters");

/** The new password of a PasswordForm, typed twice. One rule for set-up, reset and change. */
export function readNewPassword(
  formData: FormData,
): { ok: true; password: string } | { ok: false; error: string } {
  const parsed = NewPassword.safeParse(formData.get("password"));
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid" };
  }
  if (formData.get("confirm") !== parsed.data) {
    return { ok: false, error: "Passwords don't match." };
  }
  return { ok: true, password: parsed.data };
}
