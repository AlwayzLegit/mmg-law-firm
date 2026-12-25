import { describe, expect, it } from "vitest";

import { firstHeaderField, headerBlock, htmlToText } from "./mail-parse";

const RAW = [
  "Authentication-Results: mx.cloudflare.net;",
  "\tspf=pass smtp.mailfrom=example.org;",
  " dmarc=pass header.from=example.org",
  "Received: from x",
  "Authentication-Results: mx.cloudflare.net; dmarc=fail",
  "Subject: Hello",
  "",
  "Authentication-Results: mx.cloudflare.net; dmarc=pass (in the body)",
].join("\r\n");

describe("reading the raw message", () => {
  it("the header block ends at the first blank line", () => {
    expect(headerBlock(RAW)).not.toContain("in the body");
  });
  it("takes the FIRST field of a name, unfolded, and never one from the body", () => {
    expect(firstHeaderField(RAW, "authentication-results")).toBe("mx.cloudflare.net; spf=pass smtp.mailfrom=example.org; dmarc=pass header.from=example.org");
    expect(firstHeaderField(RAW, "Subject")).toBe("Hello");
    expect(firstHeaderField(RAW, "X-Missing")).toBeNull();
    expect(firstHeaderField("Subject: a\r\n\r\nAuthentication-Results: mx.cloudflare.net; dmarc=pass", "Authentication-Results")).toBeNull();
  });
  it("turns an HTML-only mail into text", () => {
    const text = htmlToText("<style>p{}</style><p>Hello&nbsp;there</p><script>x()</script><div>Line &amp; two<br>three</div>");
    expect(text).toContain("Hello there");
    expect(text).toContain("Line & two");
    expect(text).not.toContain("x()");
    expect(text).not.toContain("<");
  });
});
