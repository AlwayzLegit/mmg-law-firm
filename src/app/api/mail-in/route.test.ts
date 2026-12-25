import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  inbox: true,
  receive: vi.fn(),
}));

vi.mock("@/lib/env", () => ({ env: { CRON_SECRET: "cron-secret-for-tests" } }));
vi.mock("@/lib/leads/replies/runtime", () => ({
  replyFlags: async () => ({ inbox: mocks.inbox }),
}));
vi.mock("@/lib/leads/replies/site", () => ({ receiveMail: mocks.receive }));

import { POST } from "./route";

const MAIL = { to: "reply+abc@inbox-staging.mmg-lawfirm.com", from: "pat@example.org", subject: "Re", text: "Hello", messageId: "<m1@x>", authResults: "mx.cloudflare.net; dmarc=pass", attachmentCount: 0 };
const post = (body: unknown, token: string | null = "cron-secret-for-tests") =>
  POST(
    new NextRequest("https://staging.mmg-lawfirm.com/api/mail-in", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

describe("POST /api/mail-in", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.inbox = true;
    mocks.receive.mockResolvedValue({ outcome: "thread", leadId: "lead-1" });
  });

  it("is 404 while LEAD_INBOX is off, even with the token", async () => {
    mocks.inbox = false;
    expect((await post(MAIL)).status).toBe(404);
    expect(mocks.receive).not.toHaveBeenCalled();
  });

  it("is 401 without the token or with a wrong one", async () => {
    expect((await post(MAIL, null)).status).toBe(401);
    expect((await post(MAIL, "wrong")).status).toBe(401);
    expect(mocks.receive).not.toHaveBeenCalled();
  });

  it("refuses a body that is not a mail", async () => {
    expect((await post("{not json")).status).toBe(400);
    expect((await post({ to: "x" })).status).toBe(400);
    expect(mocks.receive).not.toHaveBeenCalled();
  });

  it("hands the mail over and answers with the outcome word only", async () => {
    const res = await post(MAIL);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: "thread" });
    expect(mocks.receive).toHaveBeenCalledExactlyOnceWith(MAIL);
  });

  it("says held with the reason, and 500 when it could not be stored", async () => {
    mocks.receive.mockResolvedValueOnce({ outcome: "held", reason: "sender-mismatch" });
    expect(await (await post(MAIL)).json()).toEqual({ ok: true, outcome: "held", reason: "sender-mismatch" });
    mocks.receive.mockResolvedValueOnce({ outcome: "error" });
    expect((await post(MAIL)).status).toBe(500);
  });
});
