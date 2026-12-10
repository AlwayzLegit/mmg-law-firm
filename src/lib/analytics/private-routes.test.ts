import { afterEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { readFileSync, existsSync } from "node:fs";
import {
  isPrivateAnalyticsPath,
  isPrivateAnalyticsUrl,
  withoutPrivateAnalyticsUrls,
  filterPublicAnalyticsEvent,
} from "./private-routes";
import { googleAnalyticsInit } from "./google-init";
import { track, drainTrackQueue } from "./track";

const origin = "https://www.mmg-lawfirm.com";
const internal = [
  "/admin",
  "/admin/leads?q=dummy",
  "/admin/unknown",
  "/login",
  "/login/",
  "/onboarding",
  "/forgot-password",
  "/reset-password",
  "/auth/callback",
  "/%61dmin/leads",
  "/ADMIN",
];

describe("private analytics boundary", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("rejects private pageviews/pageleaves and stale explicit events after navigation", () => {
    for (const event of ["$pageview", "$pageleave", "phone_click"]) {
      expect(
        filterPublicAnalyticsEvent(
          { event, properties: { $current_url: origin + "/admin?q=dummy" } },
          { origin, pathname: "/contact" },
        ),
      ).toBeNull();
      expect(
        filterPublicAnalyticsEvent(
          { event, properties: { $current_url: origin + "/contact" } },
          { origin, pathname: "/admin" },
        ),
      ).toBeNull();
    }
    expect(
      filterPublicAnalyticsEvent(null, { origin, pathname: "/contact" }),
    ).toBeNull();
  });
  it("keeps public survey/custom properties and event identity unchanged", () => {
    const event = {
      event: "survey sent",
      uuid: "dummy",
      properties: {
        token: "phc_dummy",
        $current_url: origin + "/contact",
        $survey_response: "dummy public response",
        $set_once: { $initial_referrer: origin + "/admin?q=dummy" },
      },
    };
    expect(
      filterPublicAnalyticsEvent(event, { origin, pathname: "/contact" }),
    ).toEqual({ ...event, properties: { ...event.properties, $set_once: {} } });
  });
  it.each(internal)("excludes %s", (path) =>
    expect(isPrivateAnalyticsPath(path)).toBe(true),
  );
  it.each([
    "/",
    "/contact",
    "/practice-areas/car-accidents",
    "/administration",
    "/login-help",
    "/blog/admin-advice",
    "/contact?next=/admin",
  ])("preserves public path %s", (path) =>
    expect(isPrivateAnalyticsPath(path)).toBe(false),
  );
  it("recognizes apex/www private referrers but not external login pages", () => {
    expect(
      isPrivateAnalyticsUrl("https://mmg-lawfirm.com/admin?q=dummy", origin),
    ).toBe(true);
    expect(isPrivateAnalyticsUrl("/login?next=/admin", origin)).toBe(true);
    expect(isPrivateAnalyticsUrl("https://other.example/login", origin)).toBe(
      false,
    );
  });
  it("redacts legacy nested internal URLs without touching public properties or SDK tokens", () => {
    const input = {
      token: "phc_dummy",
      $current_url: origin + "/contact?utm_source=public",
      $referrer: origin + "/admin/leads?q=dummy",
      $set: {
        $initial_current_url: origin + "/login?next=dummy",
        $initial_pathname: "/admin",
        $initial_referrer: "https://search.example/",
      },
      array: ["/admin/private", "/contact"],
      flag: true,
    };
    expect(withoutPrivateAnalyticsUrls(input, origin)).toEqual({
      token: "phc_dummy",
      $current_url: origin + "/contact?utm_source=public",
      $set: { $initial_referrer: "https://search.example/" },
      array: ["/contact"],
      flag: true,
    });
    expect(input.$referrer).toContain("dummy");
  });
  it("does not enqueue internal events or replay a queue on an internal page", () => {
    const dispatchEvent = vi.fn();
    vi.stubGlobal("window", {
      location: { pathname: "/admin/leads" },
      dispatchEvent,
      __mmgTrackQueue: [["old", { pathname: "/admin" }]],
    });
    track("phone_click", { pathname: "/admin/leads" });
    expect(dispatchEvent).not.toHaveBeenCalled();
    expect(drainTrackQueue()).toEqual([]);
    expect(window.__mmgTrackQueue).toEqual([]);
  });
  it("keeps roots separate and private documents analytics-free by default", () => {
    expect(existsSync("src/app/layout.tsx")).toBe(false);
    expect(existsSync("src/app/(marketing)/page.tsx")).toBe(false);
    expect(readFileSync("src/app/(marketing)/(home)/page.tsx", "utf8")).toContain('metadata = v3Metadata("home")');
    expect(existsSync("src/app/(marketing)/(home)/layout.tsx")).toBe(true);
    expect(existsSync("src/app/error.tsx")).toBe(false);
    for (const group of ["(admin)", "(marketing)"]) {
      expect(readFileSync(`src/app/${group}/error.tsx`, "utf8")).toContain(
        "@/components/layout/route-error",
      );
    }
    const admin = readFileSync("src/app/(admin)/layout.tsx", "utf8");
    expect(admin).not.toContain("publicAnalytics");
    expect(readFileSync("src/app/(marketing)/layout.tsx", "utf8")).toContain(
      "<RootDocument publicAnalytics>",
    );
    expect(
      readFileSync("src/components/layout/root-document.tsx", "utf8"),
    ).toContain("publicAnalytics = false");
  });
});

describe("Google bootstrap (isolated; never sends network traffic)", () => {
  function init(
    path: string,
    referrer = "",
    extra: Record<string, unknown> = {},
    doc: Record<string, unknown> = {},
  ) {
    const win: Record<string, unknown> = { location: new URL(path, origin), ...extra };
    runInNewContext(googleAnalyticsInit("G-TESTONLY"), {
      window: win,
      document: { referrer, ...doc },
      URL,
    });
    return {
      win,
      commands:
        (win.dataLayer as IArguments[] | undefined)?.map((args) =>
          Array.from(args),
        ) ?? [],
    };
  }
  it.each(internal)("never configures GA on %s", (path) => {
    const { win, commands } = init(path);
    expect(commands).toEqual([]);
    expect(win["ga-disable-G-TESTONLY"]).toBe(true);
  });
  const configOf = (commands: unknown[][]) => commands.find((c) => c[0] === "config");
  it("preserves one initial pageview and existing public attribution", () => {
    const { commands } = init("/contact", "https://search.example/?q=public");
    expect(commands.filter((c) => c[0] === "config")).toHaveLength(1);
    expect(configOf(commands)).toEqual([
      "config",
      "G-TESTONLY",
      { send_page_view: true, allow_google_signals: false, allow_ad_personalization_signals: false },
    ]);
  });
  it("sets Consent Mode defaults before js and config, with advertising denied", () => {
    const { commands } = init("/contact");
    expect(commands.map((c) => c[0])).toEqual(["consent", "consent", "set", "js", "config"]);
    expect(commands[0]).toEqual([
      "consent",
      "default",
      { ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied", analytics_storage: "granted" },
    ]);
    const regional = commands[1][2] as { analytics_storage: string; region: string[] };
    expect(regional.analytics_storage).toBe("denied");
    expect(regional.region).toEqual(expect.arrayContaining(["DE", "GB", "CH"]));
    expect(commands[2]).toEqual(["set", "ads_data_redaction", true]);
  });
  it("sends nothing when the browser sends Global Privacy Control or opted out", () => {
    const gpc = init("/contact", "", { navigator: { globalPrivacyControl: true } });
    expect(gpc.commands).toEqual([]);
    expect(gpc.win.gtag).toBeUndefined();
    const optOut = init("/contact", "", {
      localStorage: { getItem: (k: string) => (k === "ga-opt-out" ? "1" : null) },
    });
    expect(optOut.commands).toEqual([]);
  });
  it("turns tel and mailto clicks into GA events without the number or address", () => {
    let onClick: ((e: unknown) => void) | undefined;
    const { win } = init("/contact", "", {}, {
      addEventListener: (name: string, fn: (e: unknown) => void) => {
        if (name === "click") onClick = fn;
      },
    });
    const click = (href: string) =>
      onClick?.({ target: { closest: () => ({ getAttribute: () => href }) } });
    click("tel:+18185550100");
    click("mailto:intake@example.com");
    click("/contact");
    const commands = (win.dataLayer as IArguments[]).map((args) => Array.from(args));
    expect(commands.filter((c) => c[0] === "event")).toEqual([
      ["event", "phone_call_click", { link_location: "/contact" }],
      ["event", "email_click", { link_location: "/contact" }],
    ]);
  });
  it.each([
    origin + "/admin/leads?q=dummy",
    "https://mmg-lawfirm.com/login?next=dummy",
  ])("drops an internal referrer %s", (referrer) => {
    expect(configOf(init("/contact", referrer).commands)).toEqual([
      "config",
      "G-TESTONLY",
      {
        send_page_view: true,
        allow_google_signals: false,
        allow_ad_personalization_signals: false,
        page_referrer: "",
      },
    ]);
  });
  function loadHarness() {
    const appended: { src: string; async: boolean }[] = [];
    const listeners = new Map<string, () => void>();
    const timers: { fn: () => void; ms: number }[] = [];
    let cleared = 0;
    let idle: (() => void) | undefined;
    const win: Record<string, unknown> = {
      location: new URL("/contact", origin),
      addEventListener: (name: string, fn: () => void) => listeners.set(name, fn),
      removeEventListener: (name: string) => listeners.delete(name),
      requestIdleCallback: (cb: () => void, opts: { timeout: number }) => {
        expect(opts.timeout).toBe(2000);
        idle = cb;
      },
    };
    runInNewContext(googleAnalyticsInit("G-TESTONLY"), {
      window: win,
      document: {
        referrer: "",
        readyState: "complete",
        createElement: () => ({ src: "", async: false }),
        head: { appendChild: (s: { src: string; async: boolean }) => appended.push(s) },
      },
      URL,
      encodeURIComponent,
      setTimeout: (fn: () => void, ms: number) => timers.push({ fn, ms }),
      clearTimeout: () => cleared++,
    });
    return { appended, listeners, timers, runIdle: () => idle?.(), cleared: () => cleared };
  }
  const gtagScript = { src: "https://www.googletagmanager.com/gtag/js?id=G-TESTONLY", async: true };

  it("loads the gtag library on the first interaction, once idle", () => {
    const h = loadHarness();
    expect([...h.listeners.keys()].sort()).toEqual(
      ["keydown", "pointerdown", "pointermove", "scroll", "touchstart", "wheel"],
    );
    h.runIdle();
    expect(h.appended).toHaveLength(0); // nothing before the visitor acts
    const scroll = h.listeners.get("scroll")!;
    const touch = h.listeners.get("touchstart")!;
    scroll();
    expect(h.listeners.size).toBe(0); // listeners removed
    expect(h.cleared()).toBe(1); // fallback timer cancelled
    expect(h.appended).toHaveLength(0); // not inside the event handler
    h.runIdle();
    touch(); // a second interaction must not load it twice
    expect(h.appended).toEqual([gtagScript]);
  });
  it("loads the gtag library after 20 s for a visitor who only reads", () => {
    const h = loadHarness();
    expect(h.timers.map((t) => t.ms)).toEqual([20000]);
    h.timers[0].fn();
    h.runIdle();
    expect(h.appended).toEqual([gtagScript]);
  });
  it("does not inject a script-closing sequence from configuration", () => {
    expect(googleAnalyticsInit("</script>")).not.toContain("</script>");
  });
});
