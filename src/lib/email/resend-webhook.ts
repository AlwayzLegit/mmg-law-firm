import crypto from "node:crypto";

/**
 * How old a signed Resend (Svix) webhook may be, either way (audit MMG-L4).
 * Svix's own libraries use the same five minutes. Without it a captured
 * request, with its valid signature, could be sent again at any later time.
 */
export const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

/**
 * Verify a Resend (Svix) webhook signature. The signed content is
 * `${svix-id}.${svix-timestamp}.${body}`, HMAC-SHA256 with the base64-decoded
 * portion of the `whsec_` secret, base64-encoded. The `svix-signature` header
 * is a space-separated list of `v1,<sig>` entries. `svix-timestamp` is in
 * seconds and must be within WEBHOOK_TOLERANCE_SECONDS of now.
 */
export function verifyResendSignature(
  secret: string,
  id: string,
  timestamp: string,
  body: string,
  signatureHeader: string,
  nowMs: number = Date.now(),
): boolean {
  if (!secret || !id || !timestamp || !signatureHeader) return false;
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  const age = Math.abs(nowMs / 1000 - Number(timestamp));
  if (age > WEBHOOK_TOLERANCE_SECONDS) return false;
  const key = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const expected = crypto
    .createHmac("sha256", Buffer.from(key, "base64"))
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  const expectedBuf = Buffer.from(expected);
  return signatureHeader
    .split(" ")
    .map((part) => part.split(",")[1])
    .filter(Boolean)
    .some((sig) => {
      const b = Buffer.from(sig);
      return (
        expectedBuf.length === b.length &&
        crypto.timingSafeEqual(expectedBuf, b)
      );
    });
}
