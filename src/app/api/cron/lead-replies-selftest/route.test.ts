import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { repliesTestDb } from "@/test/replies-db";

const mocks = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  site: { url: "https://staging.mmg-lawfirm.com" },
  sendEmail: vi.fn(),
}));

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: async () => ({ env: mocks.env }) }));
vi.mock("@/lib/env", () => ({ env: { CRON_SECRET: "cron-secret-for-tests" } }));
vi.mock("@/lib/seo/canonical", () => ({ siteUrl: () => mocks.site.url }));
vi.mock("@/lib/email/resend", () => ({ sendEmail: mocks.sendEmail }));

import { POST } from "./route";

const post = (token: string | null = "cron-secret-for-tests") =>
  POST(
    new NextRequest("https://staging.mmg-lawfirm.com/api/cron/lead-replies-selftest", {
      method: "POST",
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }),
  );

describe("POST /api/cron/lead-replies-selftest", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.site.url = "https://staging.mmg-lawfirm.com";
    mocks.sendEmail.mockResolvedValue({ ok: true, id: "em_1" });
    mocks.env = {
      DB: repliesTestDb().db,
      LEADS_REHEARSAL: "1",
      LEAD_TEST_RECIPIENTS: "delivered@resend.dev",
      LEAD_CLIENT_SENDER: "on",
      LEAD_INBOX: "on",
      LEAD_SORTING: "on",
    };
  });

  it("is 404 anywhere LEADS_REHEARSAL is not 1 (production), token or not", async () => {
    delete mocks.env.LEADS_REHEARSAL;
    expect((await post()).status).toBe(404);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("needs the token", async () => {
    expect((await post(null)).status).toBe(401);
    expect((await post("wrong")).status).toBe(401);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("runs every check, sends one note to the test address from the client-facing sender, and shows the switches", async () => {
    const res = await post();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      cleaned: true,
      flags: { instantNote: "off", sorting: "on", approvalQueue: "off", inbox: "on", clientSender: "on" },
    });
    expect(Object.values(body.checks).every(Boolean)).toBe(true);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    expect(mocks.sendEmail.mock.calls[0][0]).toMatchObject({ to: "delivered@resend.dev", from: '"MMG Law Firm" <intake@mmg-lawfirm.com>' });
    expect(JSON.stringify(body)).not.toContain("@");
  });

  it("refuses when the site address is production, whatever the rehearsal var says", async () => {
    mocks.site.url = "https://www.mmg-lawfirm.com";
    const res = await post();
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ ok: false, reason: "refused on production" });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
});
