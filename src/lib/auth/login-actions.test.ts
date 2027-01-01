import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rate: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
  profile: vi.fn(),
  provider: vi.fn(),
  better: vi.fn(),
  headers: vi.fn(),
  link: vi.fn(),
  audit: vi.fn(),
  send: vi.fn(),
  recovery: vi.fn(),
  generateLink: vi.fn(),
  after: [] as { label: string; task: () => Promise<unknown> }[],
}));
// The tasks wait here until a test runs them, as the real helper keeps them until the answer is out.
vi.mock("@/lib/after-response", () => ({
  runAfterResponse: (label: string, task: () => Promise<unknown>) => {
    mocks.after.push({ label, task });
  },
}));
vi.mock("next/headers", () => ({ headers: mocks.headers }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.rate }));
vi.mock("@/lib/auth/provider", () => ({ authProvider: mocks.provider }));
vi.mock("@/lib/auth/session", () => ({
  signInWithBetterAuth: mocks.better,
  createBetterRecoveryLink: mocks.recovery,
  requestBetterSignInLink: mocks.link,
}));
vi.mock("@/lib/audit", () => ({ logAudit: mocks.audit }));
vi.mock("@/lib/email/resend", () => ({ sendEmail: mocks.send }));
vi.mock("@/lib/seo/canonical", () => ({ siteUrl: (p: string) => `https://example.test${p}` }));
vi.mock("@/lib/supabase/server", () => ({
  getServerSupabase: async () => ({
    auth: { signInWithPassword: mocks.signIn, signOut: mocks.signOut },
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  getServiceSupabase: () => ({
    auth: { admin: { generateLink: mocks.generateLink } },
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: mocks.profile }) }),
    }),
  }),
}));
import { loginWithPassword, requestPasswordReset, requestSignInLink } from "./login-actions";

/** Runs what was left for after the answer, and gives back what escaped it. */
async function runAfter(): Promise<unknown[]> {
  const escaped: unknown[] = [];
  for (const { task } of mocks.after.splice(0)) {
    await task().catch((err: unknown) => escaped.push(err));
  }
  return escaped;
}

const INPUT = { email: " Admin@Example.com ", password: "correct horse" };

function supabaseMode() {
  mocks.provider.mockReturnValue("supabase");
  mocks.headers.mockResolvedValue(new Headers({ "cf-connecting-ip": "198.51.100.7" }));
  mocks.rate.mockResolvedValue({ allowed: true });
  mocks.signIn.mockResolvedValue({ data: { user: { id: "u1" } }, error: null });
  mocks.profile.mockResolvedValue({ data: { user_id: "u1" } });
}

afterEach(() => {
  vi.clearAllMocks();
  mocks.after.length = 0;
});

// Audit MMG-M3: the Supabase sign-in had no limit of its own.
describe("loginWithPassword on the Supabase path", () => {
  it("counts one attempt per address and per client IP, then signs in", async () => {
    supabaseMode();
    const res = await loginWithPassword({ ...INPUT, next: "/admin/leads" });
    expect(res).toEqual({ ok: true, redirect: "/admin/leads" });
    expect(mocks.rate).toHaveBeenCalledTimes(2);
    expect(mocks.rate).toHaveBeenCalledWith("login:admin@example.com", 10);
    expect(mocks.rate).toHaveBeenCalledWith("login-ip:198.51.100.7", 30);
  });

  it("refuses before the password is checked when the address is over its window", async () => {
    supabaseMode();
    mocks.rate.mockImplementation(async (key: string) =>
      key.startsWith("login:") ? { allowed: false, retryAfterSeconds: 60 } : { allowed: true },
    );
    const res = await loginWithPassword(INPUT);
    expect(res).toEqual({ ok: false, error: "Too many sign-in attempts. Try again later." });
    expect(mocks.signIn).not.toHaveBeenCalled();
  });

  it("refuses when the client IP is over its window", async () => {
    supabaseMode();
    mocks.rate.mockImplementation(async (key: string) =>
      key.startsWith("login-ip:") ? { allowed: false, retryAfterSeconds: 60 } : { allowed: true },
    );
    const res = await loginWithPassword(INPUT);
    expect(res.ok).toBe(false);
    expect(mocks.signIn).not.toHaveBeenCalled();
  });

  it("still limits by address when the request headers cannot be read", async () => {
    supabaseMode();
    mocks.headers.mockRejectedValue(new Error("no request scope"));
    const res = await loginWithPassword(INPUT);
    expect(res.ok).toBe(true);
    expect(mocks.rate).toHaveBeenCalledWith("login:admin@example.com", 10);
    expect(mocks.rate).toHaveBeenCalledWith("login-ip:unknown", 30);
  });

  it("does not count an empty form", async () => {
    supabaseMode();
    const res = await loginWithPassword({ email: "not-an-email", password: "" });
    expect(res.ok).toBe(false);
    expect(mocks.rate).not.toHaveBeenCalled();
  });

  it("a wrong password is still the same plain answer", async () => {
    supabaseMode();
    mocks.signIn.mockResolvedValue({ data: { user: null }, error: { message: "Invalid login credentials" } });
    expect(await loginWithPassword(INPUT)).toEqual({ ok: false, error: "Incorrect email or password." });
  });
});

describe("loginWithPassword on the Better Auth path", () => {
  it("leaves the limit to Better Auth's own hook and does not count twice", async () => {
    mocks.provider.mockReturnValue("better-auth");
    mocks.better.mockResolvedValue({ ok: true, userId: "u1" });
    const res = await loginWithPassword(INPUT);
    expect(res).toEqual({ ok: true, redirect: "/admin" });
    expect(mocks.rate).not.toHaveBeenCalled();
    expect(mocks.signIn).not.toHaveBeenCalled();
  });
});

// OPS-813: "Email me a sign-in link".
describe("requestSignInLink", () => {
  function betterMode() {
    mocks.provider.mockReturnValue("better-auth");
    mocks.headers.mockResolvedValue(new Headers({ "cf-connecting-ip": "198.51.100.7" }));
    mocks.rate.mockResolvedValue({ allowed: true });
    mocks.link.mockResolvedValue({ userId: "u1", sentTo: "admin@example.com" });
  }

  it("asks for a link for the lower-cased address, counts it, and audits the request", async () => {
    betterMode();
    expect(await requestSignInLink({ email: " Admin@Example.com " })).toEqual({ ok: true });
    expect(mocks.rate).toHaveBeenCalledWith("signin-link:admin@example.com", 5);
    expect(mocks.rate).toHaveBeenCalledWith("signin-link-ip:198.51.100.7", 30);
    await runAfter();
    expect(mocks.link).toHaveBeenCalledWith("admin@example.com", expect.any(Function));
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ actor_id: "u1", action: "signin_link_requested", diff: { method: "link", sent: true, forwarded: false } }),
    );
  });

  it("answers the same, and audits nothing, for an address that is not an admin", async () => {
    betterMode();
    mocks.link.mockResolvedValue({ userId: null, sentTo: null });
    expect(await requestSignInLink({ email: "nobody@example.com" })).toEqual({ ok: true });
    await runAfter();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("answers the same and asks for nothing when a window is full or the email is not one", async () => {
    betterMode();
    mocks.rate.mockImplementation(async (key: string) => ({ allowed: !key.startsWith("signin-link-ip:") }));
    expect(await requestSignInLink({ email: "admin@example.com" })).toEqual({ ok: true });
    expect(mocks.after).toHaveLength(0);
    mocks.rate.mockResolvedValue({ allowed: true });
    expect(await requestSignInLink({ email: "not-an-email" })).toEqual({ ok: true });
    expect(mocks.after).toHaveLength(0);
  });

  it("does nothing on the Supabase path", async () => {
    supabaseMode();
    expect(await requestSignInLink({ email: "admin@example.com" })).toEqual({ ok: true });
    expect(mocks.rate).not.toHaveBeenCalled();
    expect(mocks.after).toHaveLength(0);
  });

  it("answers the same when making the link fails: the failure comes after the answer", async () => {
    betterMode();
    mocks.link.mockRejectedValue(new Error("db down"));
    expect(await requestSignInLink({ email: "admin@example.com" })).toEqual({ ok: true });
    expect(await runAfter()).toEqual([new Error("db down")]); // logged by runAfterResponse
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});

describe("a request for an emailed link gives nothing away", () => {
  const forms = [
    { name: "sign-in link", ask: requestSignInLink, scope: "signin-link" },
    { name: "password reset", ask: requestPasswordReset, scope: "pw-reset" },
  ] as const;

  function setup() {
    mocks.provider.mockReturnValue("better-auth");
    mocks.headers.mockResolvedValue(new Headers({ "cf-connecting-ip": "198.51.100.7" }));
    mocks.rate.mockResolvedValue({ allowed: true });
    mocks.send.mockResolvedValue({ ok: true, id: "m1" });
    // Only admin@ is an admin. The link form mails through the sender it is given.
    mocks.link.mockImplementation(
      async (email: string, mail: (m: object) => Promise<{ ok: boolean }>) => {
        if (email !== "admin@example.com") return { userId: null, sentTo: null };
        const sent = await mail({ to: email, subject: "Sign in", html: "link" });
        return { userId: "u1", sentTo: sent.ok ? email : null };
      },
    );
    mocks.recovery.mockImplementation(async (email: string) =>
      email === "admin@example.com"
        ? { userId: "u1", to: email, url: "https://example.test/auth/callback?token=t" }
        : null,
    );
  }

  it.each(forms)("$name: the answer is out before the address is looked up, admin or not", async ({ ask, scope }) => {
    setup();
    for (const email of ["admin@example.com", "nobody@example.com"]) {
      mocks.rate.mockClear();
      expect(await ask({ email })).toEqual({ ok: true });
      // The same work for both before the answer: two counters, and nothing that knows the admins.
      expect(mocks.rate.mock.calls).toEqual([
        [`${scope}:${email}`, 5],
        [`${scope}-ip:198.51.100.7`, 30],
      ]);
      expect(mocks.link).not.toHaveBeenCalled();
      expect(mocks.recovery).not.toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();
    }
    expect(mocks.after.map((t) => t.label)).toEqual([scope, scope]);
    expect(await runAfter()).toEqual([]);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ to: "admin@example.com" });
  });

  it("password reset: the request is logged after the answer, for an admin only, without the link", async () => {
    setup();
    for (const email of ["nobody@example.com", "admin@example.com"]) await requestPasswordReset({ email });
    expect(mocks.audit).not.toHaveBeenCalled();
    await runAfter();
    expect(mocks.audit.mock.calls).toEqual([
      [
        {
          actor_id: "u1",
          entity: "admin_profiles",
          entity_id: "u1",
          action: "reset_link_requested",
          diff: { method: "link", sent: true, forwarded: false },
        },
      ],
    ]);
  });

  it("password reset: goes to the forward address of an account with no mailbox, or nowhere", async () => {
    setup();
    mocks.recovery.mockResolvedValue({ userId: "w1", to: "inbox@example.com", url: "https://example.test/x" });
    await requestPasswordReset({ email: "worker@example.com" });
    await runAfter();
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ to: "inbox@example.com" });
    expect(mocks.audit.mock.calls[0][0]).toMatchObject({ diff: { sent: true, forwarded: true } });
    mocks.send.mockClear();
    mocks.recovery.mockResolvedValue({ userId: "w1", to: null });
    await requestPasswordReset({ email: "worker@example.com" });
    await runAfter();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.audit.mock.calls[1][0]).toMatchObject({ diff: { sent: false } });
  });

  it.each(forms)("$name: answers even when the database and the mail service never do", async ({ ask }) => {
    setup();
    const never = () => new Promise<never>(() => {});
    mocks.link.mockImplementation(never);
    mocks.recovery.mockImplementation(never);
    mocks.send.mockImplementation(never);
    expect(await ask({ email: "admin@example.com" })).toEqual({ ok: true });
  });

  it.each(forms)("$name: stops at 30 an hour for one visitor, with the same answer", async ({ ask, scope }) => {
    setup();
    mocks.rate.mockImplementation(async (key: string) => ({ allowed: !key.startsWith(`${scope}-ip:`) }));
    expect(await ask({ email: "admin@example.com" })).toEqual({ ok: true });
    expect(mocks.after).toHaveLength(0);
  });

  it.each(forms)("$name: tries a failed send again, then logs it without the address", async ({ ask, scope }) => {
    setup();
    vi.useFakeTimers();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mocks.send.mockResolvedValue({ ok: false, error: "refused for admin@example.com" });
      await ask({ email: "admin@example.com" });
      const done = runAfter();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await done).toEqual([]);
      expect(mocks.send).toHaveBeenCalledTimes(3);
      expect(error.mock.calls).toEqual([[`[${scope}] link mail not sent: 3 tries failed`]]);

      // A mail service that never answers is given up before the Worker is stopped, and logged.
      error.mockClear();
      mocks.send.mockImplementation(() => new Promise(() => {}));
      await ask({ email: "admin@example.com" });
      const hung = runAfter();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await hung).toEqual([]);
      expect(error.mock.calls).toEqual([[`[${scope}] link mail not sent: no answer in time`]]);
    } finally {
      error.mockRestore();
      vi.useRealTimers();
    }
  });

  it("password reset on the Supabase path: the same order, and a mail only for an admin", async () => {
    supabaseMode();
    mocks.send.mockResolvedValue({ ok: true });
    mocks.generateLink.mockResolvedValue({
      data: { user: { id: "u1" }, properties: { hashed_token: "h" } },
      error: null,
    });
    expect(await requestPasswordReset({ email: "admin@example.com" })).toEqual({ ok: true });
    expect(mocks.generateLink).not.toHaveBeenCalled();
    await runAfter();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    mocks.profile.mockResolvedValue({ data: null });
    await requestPasswordReset({ email: "nobody@example.com" });
    await runAfter();
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });
});
