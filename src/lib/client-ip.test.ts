import { describe, expect, it } from "vitest";

import { clientIpFrom, clientIpFromHeaders } from "./client-ip";

// MMG-21. All addresses are documentation ranges (RFC 5737, RFC 3849).
describe("clientIpFrom", () => {
  it("prefers cf-connecting-ip over everything else", () => {
    expect(
      clientIpFrom({
        cfConnectingIp: "198.51.100.1",
        forwardedFor: "203.0.113.1, 203.0.113.2",
        realIp: "203.0.113.3",
      }),
    ).toBe("198.51.100.1");
  });

  it("ignores a spoofed first hop: the last x-forwarded-for hop is the one a proxy wrote", () => {
    // The client sent "1.1.1.1" (or rotates it per request); the proxy appended the real address.
    expect(clientIpFrom({ forwardedFor: "1.1.1.1, 198.51.100.7" })).toBe(
      "198.51.100.7",
    );
    expect(clientIpFrom({ forwardedFor: "9.9.9.9, 8.8.8.8, 198.51.100.7" })).toBe(
      "198.51.100.7",
    );
  });

  it("gives the same key however the spoofed hop is rotated", () => {
    const keys = ["10.0.0.1", "10.0.0.2", "not-an-ip", ""].map((fake) =>
      clientIpFrom({ forwardedFor: `${fake}, 198.51.100.7` }),
    );
    expect(new Set(keys)).toEqual(new Set(["198.51.100.7"]));
  });

  it("a spoofed x-forwarded-for cannot override cf-connecting-ip", () => {
    expect(
      clientIpFrom({
        cfConnectingIp: "198.51.100.7",
        forwardedFor: "1.1.1.1",
      }),
    ).toBe("198.51.100.7");
  });

  it("falls back to x-real-ip, and to null when nothing is usable", () => {
    expect(clientIpFrom({ realIp: "198.51.100.9" })).toBe("198.51.100.9");
    expect(clientIpFrom({})).toBeNull();
    expect(clientIpFrom({ forwardedFor: "198.51.100.7, " })).toBeNull();
  });

  it("skips a value that is not an address, and accepts IPv6", () => {
    expect(
      clientIpFrom({
        cfConnectingIp: "not-an-ip; DROP TABLE leads",
        forwardedFor: "2001:db8::1",
      }),
    ).toBe("2001:db8::1");
    expect(clientIpFrom({ cfConnectingIp: "1".repeat(100) })).toBe(
      "1".repeat(45),
    );
  });
});

describe("clientIpFromHeaders", () => {
  it("reads the three headers of a request", () => {
    expect(
      clientIpFromHeaders(
        new Headers({
          "cf-connecting-ip": " 198.51.100.1 ",
          "x-forwarded-for": "1.1.1.1",
        }),
      ),
    ).toBe("198.51.100.1");
    expect(
      clientIpFromHeaders(new Headers({ "x-forwarded-for": "1.1.1.1, 198.51.100.7" })),
    ).toBe("198.51.100.7");
    expect(clientIpFromHeaders(new Headers())).toBeNull();
    expect(clientIpFromHeaders(null)).toBeNull();
  });
});
