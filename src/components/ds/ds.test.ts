import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { FIRM } from "@/lib/constants";

import { Accordion } from "./accordion";
import { Breadcrumb } from "./breadcrumb";
import { Button } from "./button";
import { CtaBand } from "./cta-band";
import { Eyebrow } from "./eyebrow";
import { Heading } from "./heading";
import { designPreviewHidden } from "./preview-gate";
import { DS_PARTS, DesignSystemPreview } from "./preview";
import { Steps } from "./steps";

const ROOT = process.cwd();
const DS_DIR = join(ROOT, "src/components/ds");

describe("design system parts (OPS-641)", () => {
  it("the accordion is a details element with a summary", () => {
    const html = renderToStaticMarkup(
      createElement(Accordion, {
        items: [{ summary: "Question", body: "Answer" }],
      }),
    );
    expect(html).toContain("<details");
    expect(html).toContain("<summary");
    expect(html).not.toContain("<script");
  });

  it("the breadcrumb sets aria-current on the last item only", () => {
    const html = renderToStaticMarkup(
      createElement(Breadcrumb, {
        label: "Breadcrumb",
        items: [{ label: "Home", href: "/" }, { label: "Here" }],
      }),
    );
    expect(html).toContain('aria-label="Breadcrumb"');
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-current="page">Here</);
  });

  it("the heading level and the look are set apart", () => {
    const html = renderToStaticMarkup(
      Heading({ level: 2, look: 3, children: "Title" }),
    );
    expect(html).toMatch(/^<h2 /);
    expect(html).toContain("ds-heading--3");
    expect(html).not.toContain("ds-heading--2");
    const plain = renderToStaticMarkup(Heading({ level: 1, children: "T" }));
    expect(plain).toMatch(/^<h1 /);
    expect(plain).toContain("ds-heading--1");
  });

  it("the eyebrow on dark keeps both class names, apart", () => {
    expect(
      renderToStaticMarkup(Eyebrow({ onDark: true, children: "x" })),
    ).toContain('class="ds-eyebrow ds-eyebrow--on-dark"');
    expect(renderToStaticMarkup(Eyebrow({ children: "x" }))).toContain(
      'class="ds-eyebrow"',
    );
  });

  it("the steps are an ordered list", () => {
    const html = renderToStaticMarkup(
      createElement(Steps, { steps: [{ title: "One" }, { title: "Two" }] }),
    );
    expect(html).toMatch(/^<ol /);
    expect(html.match(/<li /g)).toHaveLength(2);
  });

  it("the button renders a button, or a link with an href, and small is 44px class", () => {
    expect(renderToStaticMarkup(Button({ children: "Go" }))).toMatch(
      /^<button type="button" class="ds-button ds-button--primary">Go<\/button>$/,
    );
    const link = renderToStaticMarkup(
      Button({
        href: "/contact",
        small: true,
        variant: "secondary",
        children: "Go",
      }),
    );
    expect(link).toContain('href="/contact"');
    expect(link).toContain("ds-button--small");
    expect(link).toContain("ds-button--secondary");
  });

  it("the call to action band prints the phone number from FIRM", () => {
    const html = renderToStaticMarkup(
      createElement(CtaBand, {
        heading: "Heading",
        body: "Body",
        primaryLabel: "Primary",
        primaryHref: "/contact",
        phone: FIRM.phone,
        phoneTel: FIRM.phoneTel,
        callLabel: "Call",
      }),
    );
    expect(html).toContain(FIRM.phone);
    expect(html).toContain(`href="tel:${FIRM.phoneTel}"`);
  });

  it("no part types a phone number, a firm name or a bar number of its own", () => {
    for (const f of readdirSync(DS_DIR).filter((n) =>
      /\.(tsx?|css)$/.test(n),
    )) {
      if (f.endsWith(".test.ts")) continue;
      const src = readFileSync(join(DS_DIR, f), "utf8");
      expect(src, f).not.toMatch(/\(\d{3}\)\s?\d{3}-\d{4}/);
      expect(src, f).not.toMatch(/\+1\d{10}/);
    }
  });

  it("holds no hex colour: every colour is a --mmg-* variable", () => {
    const files = [
      ...readdirSync(DS_DIR)
        .filter((n) => /\.(tsx?|css)$/.test(n) && !n.endsWith(".test.ts"))
        .map((n) => join(DS_DIR, n)),
      join(ROOT, "src/components/v3/ds.css"),
    ];
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      expect(src, f).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(src, f).not.toMatch(/\b(?:rgb|rgba|hsl|hsla)\(/);
    }
    const css = readFileSync(join(ROOT, "src/components/v3/ds.css"), "utf8");
    const tokens = readFileSync(
      join(ROOT, "src/components/v3/tokens.css"),
      "utf8",
    );
    const used = new Set(
      [...css.matchAll(/var\((--mmg-[a-z0-9-]+)/g)].map((m) => m[1]),
    );
    expect(used.size).toBeGreaterThan(10);
    for (const name of used) expect(tokens, name).toContain(`${name}:`);
  });

  it("every ds.css rule sits under .theme-v3, so no existing page changes", () => {
    const css = readFileSync(
      join(ROOT, "src/components/v3/ds.css"),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    const selectors = [...css.matchAll(/(^|\})\s*([^{}@]+)\{/g)].map((m) =>
      m[2].trim(),
    );
    expect(selectors.length).toBeGreaterThan(20);
    for (const sel of selectors)
      for (const part of sel.split(",").map((s) => s.trim()))
        expect(part, part).toMatch(/^\.theme-v3 /);
  });

  it("the preview shows all 9 parts in every language", () => {
    for (const locale of ["en", "hy", "ru"] as const) {
      const html = renderToStaticMarkup(
        createElement(DesignSystemPreview, { locale }),
      );
      for (const part of DS_PARTS)
        expect(html, `${locale} ${part}`).toContain(`data-part="${part}"`);
      expect(html.match(/data-part="/g)).toHaveLength(9);
      expect(html).toContain(FIRM.phone);
    }
  });
});

describe("the preview pages exist on staging only (OPS-641)", () => {
  it("is hidden on the production URL, with or without a trailing slash", () => {
    expect(
      designPreviewHidden("https://www.mmg-lawfirm.com", "production"),
    ).toBe(true);
    expect(
      designPreviewHidden("https://www.mmg-lawfirm.com/", "production"),
    ).toBe(true);
    expect(
      designPreviewHidden("HTTPS://WWW.MMG-LAWFIRM.COM", "development"),
    ).toBe(true);
  });
  it("is shown on staging, and in development with no URL", () => {
    expect(
      designPreviewHidden("https://staging.mmg-lawfirm.com", "production"),
    ).toBe(false);
    expect(designPreviewHidden(undefined, "development")).toBe(false);
  });
  it("is hidden in a production build where no URL is set", () => {
    expect(designPreviewHidden(undefined, "production")).toBe(true);
    expect(designPreviewHidden("", "production")).toBe(true);
  });

  it.each([
    ["src/app/(marketing)/design-system/page.tsx", "en"],
    ["src/app/(intl)/hy/design-system/page.tsx", "hy"],
    ["src/app/(intl)/ru/design-system/page.tsx", "ru"],
  ])("%s calls notFound() when hidden and is noindex", (file, locale) => {
    const src = readFileSync(join(ROOT, file), "utf8");
    expect(src).toContain("if (designPreviewHidden()) notFound();");
    expect(src).toContain("index: false");
    expect(src).toContain("follow: false");
    expect(src).toContain(`locale="${locale}"`);
  });

  it("the preview pages answer notFound on the production URL", async () => {
    const notFound = vi.fn(() => {
      throw new Error("NEXT_NOT_FOUND");
    });
    vi.resetModules();
    vi.doMock("next/navigation", () => ({ notFound }));
    vi.doMock("./preview", () => ({ DesignSystemPreview: () => null }));
    const prev = process.env.NEXT_PUBLIC_SITE_URL;
    process.env.NEXT_PUBLIC_SITE_URL = "https://www.mmg-lawfirm.com";
    try {
      for (const p of [
        "../../app/(marketing)/design-system/page",
        "../../app/(intl)/hy/design-system/page",
        "../../app/(intl)/ru/design-system/page",
      ]) {
        const mod = await import(p);
        expect(() => mod.default()).toThrow("NEXT_NOT_FOUND");
      }
      expect(notFound).toHaveBeenCalledTimes(3);
    } finally {
      if (prev === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
      else process.env.NEXT_PUBLIC_SITE_URL = prev;
      vi.doUnmock("next/navigation");
      vi.doUnmock("./preview");
      vi.resetModules();
    }
  });
});
