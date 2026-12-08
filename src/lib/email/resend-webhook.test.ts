import crypto from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  WEBHOOK_TOLERANCE_SECONDS,
  verifyResendSignature,
} from "./resend-webhook";

const KEY = Buffer.from("test-signing-key-0123456789").toString("base64");
const SECRET = `whsec_${KEY}`;
const BODY = '{"type":"email.delivered","data":{"email_id":"e1"}}';
const NOW_S = 1_765_000_000;

function sign(id: string, ts: string, body: string): string {
  const sig = crypto
    .createHmac("sha256", Buffer.from(KEY, "base64"))
    .update(`${id}.${ts}.${body}`)
    .digest("base64");
  return `v1,${sig}`;
}

// Audit MMG-L4: a captured webhook cannot be sent again later.
describe("verifyResendSignature", () => {
  it("accepts a fresh, correctly signed request", () => {
    const ts = String(NOW_S);
    expect(
      verifyResendSignature(SECRET, "msg_1", ts, BODY, sign("msg_1", ts, BODY), NOW_S * 1000),
    ).toBe(true);
  });

  it("refuses a valid signature older or newer than five minutes", () => {
    expect(WEBHOOK_TOLERANCE_SECONDS).toBe(300);
    for (const ts of [String(NOW_S - 301), String(NOW_S + 301)]) {
      expect(
        verifyResendSignature(SECRET, "msg_1", ts, BODY, sign("msg_1", ts, BODY), NOW_S * 1000),
      ).toBe(false);
    }
    const edge = String(NOW_S - 300);
    expect(
      verifyResendSignature(SECRET, "msg_1", edge, BODY, sign("msg_1", edge, BODY), NOW_S * 1000),
    ).toBe(true);
  });

  it("refuses a timestamp that is not whole seconds", () => {
    for (const ts of ["", "abc", "1.5", "-1", `${NOW_S}x`]) {
      expect(
        verifyResendSignature(SECRET, "msg_1", ts, BODY, sign("msg_1", ts, BODY), NOW_S * 1000),
      ).toBe(false);
    }
  });

  it("refuses a changed body or a wrong secret", () => {
    const ts = String(NOW_S);
    const sig = sign("msg_1", ts, BODY);
    expect(verifyResendSignature(SECRET, "msg_1", ts, `${BODY} `, sig, NOW_S * 1000)).toBe(false);
    expect(
      verifyResendSignature("whsec_b3RoZXI=", "msg_1", ts, BODY, sig, NOW_S * 1000),
    ).toBe(false);
  });
});
