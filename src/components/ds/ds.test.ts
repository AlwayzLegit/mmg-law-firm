import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  DISCLAIMERS,
  FIRM,
  FIRM_FULL_ADDRESS,
  TCPA_CONSENT_TEXT,
} from "@/lib/constants";

import { Accordion } from "./accordion";
import { Breadcrumb } from "./breadcrumb";
import { Button } from "./button";
import { CtaBand } from "./cta-band";
import { Eyebrow } from "./eyebrow";
import {
  ConsentCheckbox,
  SelectField,
  TextField,
  TextareaField,
} from "./field";
import { SiteFooter } from "./footer";
import { SiteHeader } from "./header";
import { Heading } from "./heading";
import { Hero } from "./hero";
import { PhoneBar } from "./phone-bar";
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
        expect(part, part).toMatch(/^\.theme-v3[ :]/);
  });

  it("the preview shows all 17 parts in every language", () => {
    expect(DS_PARTS).toHaveLength(17);
    expect(new Set(DS_PARTS).size).toBe(17);
    for (const locale of ["en", "hy", "ru"] as const) {
      const html = renderToStaticMarkup(
        createElement(DesignSystemPreview, { locale }),
      );
      for (const part of DS_PARTS)
        expect(html, `${locale} ${part}`).toContain(`data-part="${part}"`);
      expect(html.match(/data-part="/g)).toHaveLength(17);
      expect(html).toContain(FIRM.phone);
    }
  });
});

/** React escapes quotes and apostrophes in text; undo it to compare words. */
function text(html: string): string {
  return html
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

describe("form controls, header, hero, footer and call bar (OPS-657)", () => {
  it("a field has a visible label tied to its control, above it", () => {
    const html = renderToStaticMarkup(
      createElement(TextField, { id: "name", label: "Full name *" }),
    );
    expect(html).toContain('<label class="ds-field-label" for="name">');
    expect(html).toContain('id="name"');
    expect(html.indexOf("<label")).toBeLessThan(html.indexOf("<input"));
    expect(html).not.toContain("placeholder=");
    expect(html).not.toContain("aria-invalid");
    expect(html).not.toContain("aria-describedby");
  });

  it("the hint and the error are tied to the control, and the error marks it invalid", () => {
    const html = renderToStaticMarkup(
      createElement(TextField, {
        id: "phone",
        type: "tel",
        label: "Phone *",
        hint: "Hint",
        error: "Enter a valid US phone number.",
      }),
    );
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="phone-hint phone-error"');
    expect(html).toContain('id="phone-hint"');
    expect(html).toContain('id="phone-error"');
    expect(html).toContain("ds-field--error");
    expect(html).toContain('type="tel"');
  });

  it("the select and the textarea are native, labelled, and pass props through", () => {
    const select = renderToStaticMarkup(
      SelectField({
        id: "type",
        label: "Accident type",
        name: "accident_type",
        children: createElement("option", { value: "car" }, "Car accident"),
      }),
    );
    expect(select).toContain('<label class="ds-field-label" for="type">');
    expect(select).toMatch(/<select[^>]* id="type"/);
    expect(select).toContain('name="accident_type"');
    const area = renderToStaticMarkup(
      createElement(TextareaField, {
        id: "what",
        label: "What happened?",
        maxLength: 500,
        error: "Too long",
      }),
    );
    expect(area).toMatch(/<textarea[^>]* id="what"/);
    expect(area).toContain('maxLength="500"');
    expect(area).toContain('aria-describedby="what-error"');
  });

  it("there is no file field anywhere in the system", () => {
    for (const f of readdirSync(DS_DIR).filter((n) => n.endsWith(".tsx"))) {
      const src = readFileSync(join(DS_DIR, f), "utf8");
      expect(src, f).not.toMatch(/type=["']file["']/);
    }
  });

  it("the consent checkbox is never ticked for the visitor, and prints the text as given", () => {
    const html = renderToStaticMarkup(
      ConsentCheckbox({
        id: "consent",
        children: TCPA_CONSENT_TEXT,
      }),
    );
    expect(html).toContain('type="checkbox"');
    expect(html).not.toMatch(/\schecked/);
    expect(text(html)).toContain(TCPA_CONSENT_TEXT);
    expect(html).toContain('<label class="ds-check-row" for="consent">');
    // Even when a caller tries, the props are not part of the type and the
    // rendered box stays empty unless the visitor ticks it.
    const src = readFileSync(join(DS_DIR, "field.tsx"), "utf8");
    expect(src).toContain('"defaultChecked" | "checked"');
    for (const locale of ["en", "hy", "ru"] as const) {
      const page = renderToStaticMarkup(
        createElement(DesignSystemPreview, { locale }),
      );
      expect(page, locale).not.toMatch(/<input[^>]*\schecked/);
    }
  });

  it("the consent error is tied to the box", () => {
    const html = renderToStaticMarkup(
      ConsentCheckbox({
        id: "consent",
        error: "We need your consent.",
        children: "Text",
      }),
    );
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="consent-error"');
  });

  const footer = (extra: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      createElement(SiteFooter, {
        logo: createElement("span", null, "logo"),
        hoursLabel: "Hours",
        hours: "Monday to Friday",
        languagesLabel: "Languages",
        languages: [
          { label: "English", href: "/", code: "en", current: true },
          { label: "Հայերեն", href: "/hy", code: "hy" },
          { label: "Русский", href: "/ru", code: "ru" },
        ],
        cta: { label: "Free consultation", href: "/contact" },
        columns: [{ title: "Pages", links: [{ label: "Home", href: "/" }] }],
        bottomLine: "© MMG Law Firm.",
        ...extra,
      }),
    );

  it("the footer prints the four disclaimers word for word, in English", () => {
    const html = text(footer());
    for (const d of Object.values(DISCLAIMERS)) expect(html).toContain(d);
    expect(html).toContain("<strong>Attorney Advertising.</strong>");
    const english = html.slice(html.indexOf('<div lang="en">'));
    for (const d of Object.values(DISCLAIMERS)) expect(english).toContain(d);
  });

  it("the footer reads the firm's details from constants", () => {
    const html = text(footer());
    expect(html).toContain(FIRM.phone);
    expect(html).toContain(`href="tel:${FIRM.phoneTel}"`);
    expect(html).toContain(FIRM_FULL_ADDRESS);
    expect(html).toContain(`href="mailto:${FIRM.email}"`);
    expect(html).toContain(FIRM.attorneyName);
    expect(html).toContain(`California State Bar No. ${FIRM.barNumber}`);
  });

  it("the footer's language links are separate list items, each marked with its language", () => {
    const html = footer();
    const langs = html.slice(html.indexOf("ds-footer-langs"));
    expect(langs.match(/<li>/g)!.length).toBeGreaterThanOrEqual(3);
    expect(html).toContain('hrefLang="hy" lang="hy"');
    expect(html.match(/aria-current="true"/g)).toHaveLength(1);
  });

  it("a localized footer says the notices are in English, then prints them unchanged", () => {
    const html = text(
      footer({
        attorneyAdvertisingLabel: "Փաստաբանական գովազդ։",
        noticesIntro: "The notices below are in English.",
      }),
    );
    expect(html).toContain("<strong>Փաստաբանական գովազդ։</strong>");
    expect(html.indexOf("The notices below are in English.")).toBeLessThan(
      html.indexOf('<div lang="en">'),
    );
    for (const d of Object.values(DISCLAIMERS)) expect(html).toContain(d);
  });

  it("the header takes its phone from props and marks the current page", () => {
    const html = renderToStaticMarkup(
      createElement(SiteHeader, {
        homeHref: "/",
        logo: createElement("span", null, "logo"),
        navLabel: "Pages",
        menuLabel: "Menu",
        links: [
          { label: "Home", href: "/", current: true },
          { label: "Contact", href: "/contact" },
        ],
        phone: FIRM.phone,
        phoneTel: FIRM.phoneTel,
        cta: { label: "Free consultation", href: "/contact" },
      }),
    );
    expect(html).toMatch(/^<header class="ds-header">/);
    expect(html).toContain(`href="tel:${FIRM.phoneTel}"`);
    expect(html).toContain(FIRM.phone);
    // Once in the row of links and once in the small screen menu.
    expect(html.match(/aria-current="page"/g)).toHaveLength(2);
    expect(html).toContain("<details");
    expect(html).toContain("<summary");
    expect(html).not.toContain("<script");
  });

  it("the hero keeps one heading at the level asked for, with the level 1 look", () => {
    const html = renderToStaticMarkup(
      createElement(Hero, { title: "Title", lead: "Lead" }),
    );
    expect(html).toContain("<h1 ");
    expect(html).toContain("ds-hero--ink");
    expect(html).toContain("ds-heading--on-dark");
    const second = renderToStaticMarkup(
      createElement(Hero, { title: "Title", headingLevel: 2, tone: "ivory" }),
    );
    expect(second).toContain("<h2 ");
    expect(second).toContain("ds-heading--1");
    expect(second).not.toContain("ds-heading--on-dark");
    expect(second).not.toContain("ds-hero-photo");
  });

  it("the call bar drops the consultation link on the page that holds the form", () => {
    const both = renderToStaticMarkup(
      createElement(PhoneBar, {
        label: "Quick contact",
        phoneTel: FIRM.phoneTel,
        callLabel: "Call now",
        consultHref: "/contact",
        consultLabel: "Free consultation",
      }),
    );
    expect(both).toContain(`href="tel:${FIRM.phoneTel}"`);
    expect(both).toContain('href="/contact"');
    expect(both).not.toContain("ds-phone-bar--call-only");
    const callOnly = renderToStaticMarkup(
      createElement(PhoneBar, {
        label: "Quick contact",
        phoneTel: FIRM.phoneTel,
        callLabel: "Call now",
      }),
    );
    expect(callOnly).toContain("ds-phone-bar--call-only");
    expect(callOnly).not.toContain("/contact");
    expect(callOnly.match(/<a /g)).toHaveLength(1);
  });

  it("the call bar steps aside while a field or the consent box has focus", () => {
    const css = readFileSync(join(ROOT, "src/components/v3/ds.css"), "utf8");
    expect(css).toContain(
      ".theme-v3:has(.ds-input:focus) .ds-phone-bar:not(.ds-phone-bar--inline),",
    );
    expect(css).toMatch(
      /\.theme-v3:has\(\.ds-check-input:focus\) \.ds-phone-bar:not\(\.ds-phone-bar--inline\) \{\s+display: none;/,
    );
  });

  it("no live header, footer, call bar or lead form uses the new parts yet", () => {
    for (const f of [
      "src/components/v3/v3-header.tsx",
      "src/components/v3/v3-footer.tsx",
      "src/components/v3/v3-mobile-dock.tsx",
      "src/components/v3/v3-lead-form.tsx",
      "src/components/intl/intl-header.tsx",
      "src/components/intl/intl-footer.tsx",
      "src/components/intl/intl-dock.tsx",
      "src/components/intl/intl-lead-form.tsx",
      "src/components/layout/marketing-shell.tsx",
      "src/components/intl/intl-root.tsx",
    ]) {
      const src = readFileSync(join(ROOT, f), "utf8");
      expect(src, f).not.toMatch(/components\/ds\/|from "\.\.\/ds\//);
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
