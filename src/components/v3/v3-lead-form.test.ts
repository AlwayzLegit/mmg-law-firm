/**
 * The lead form and the phone bar on the design system's parts (OPS-689).
 * Look only: the words, the fields, the consent text and its unchecked state
 * are what they were. Rendered to static markup, like src/components/ds/ds.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

let mockPath = "/practice-areas/car-accidents";
vi.mock("next/navigation", () => ({ usePathname: () => mockPath }));

import { en } from "@/lib/i18n/dictionaries/en";

import {
  isContactPath,
  PAGE_FORM_ID,
  V3MobileDock,
  goToPageForm,
} from "./v3-mobile-dock";
import { V3LeadForm } from "./v3-lead-form";

const ROOT = process.cwd();

const FIELDS = [
  { name: "name", placeholder: "Full name *", required: true, tag: "input" },
  { name: "phone", placeholder: "Phone *", required: true, tag: "input" },
  {
    name: "email",
    placeholder: "Email (optional)",
    required: false,
    tag: "input",
  },
  {
    name: "practice",
    placeholder: "Type of accident",
    required: false,
    tag: "select",
    options: [
      { value: "", label: "Type of accident" },
      { value: "car", label: "Car accident", slug: "car-accidents" },
    ],
  },
  {
    name: "case",
    placeholder: "Brief description of your case (optional)",
    required: true,
    tag: "textarea",
  },
];

function form() {
  return renderToStaticMarkup(
    createElement(V3LeadForm, {
      id: PAGE_FORM_ID,
      fields: FIELDS,
      submitLabel: "Request consultation",
    }),
  );
}

describe("the lead form on the design system fields", () => {
  it("each of the five fields has a visible label tied to its control, not an sr-only one", () => {
    const html = form();
    const labels =
      html.match(
        /<label class="ds-field-label" for="([^"]+)">([^<]*)<\/label>/g,
      ) ?? [];
    expect(labels).toHaveLength(5);
    for (const text of [
      "Full name *",
      "Phone *",
      "Email (optional)",
      "Type of accident",
      "Brief description of your case (optional)",
    ]) {
      expect(html).toContain(`>${text}</label>`);
    }
    // every label's `for` names a control with that id
    for (const m of html.matchAll(
      /<label class="ds-field-label" for="([^"]+)"/g,
    )) {
      expect(html).toMatch(
        new RegExp(`<(?:input|select|textarea)[^>]* id="${m[1]}"`),
      );
    }
    expect(html).not.toContain("sr-only");
    expect(html).not.toContain("v3-field");
    expect(html).not.toContain("placeholder=");
  });

  it("the controls are the ds controls, 5 of them, plus the consent box", () => {
    const html = form();
    expect((html.match(/class="ds-input[ "]/g) ?? []).length).toBe(5);
    expect(html).toContain("ds-select");
    expect(html).toContain("ds-textarea");
    expect(html).toContain("ds-check-input");
  });

  it("the consent box is unchecked and prints the dictionary's consent text as it is", () => {
    const html = form();
    const box = html.match(/<input[^>]*ds-check-input[^>]*>/)?.[0] ?? "";
    expect(box).toContain('type="checkbox"');
    expect(box).not.toContain("checked");
    expect(html).toContain(
      `<span class="ds-check-text">${en.leadForm.consent.replace(/&/g, "&amp;").replace(/'/g, "&#x27;").replace(/"/g, "&quot;")}</span>`,
    );
  });

  it("keeps the form id, the honeypot, no file field and the submit label", () => {
    const html = form();
    expect(html).toContain(`id="${PAGE_FORM_ID}"`);
    expect(html).toContain("Request consultation");
    expect(html).not.toContain('type="file"');
    expect(html).toContain("aria-hidden");
  });

  it("the source holds no placeholder, inline field style or hex colour for the fields", () => {
    const src = readFileSync(
      join(ROOT, "src/components/v3/v3-lead-form.tsx"),
      "utf8",
    );
    expect(src).not.toContain("DEFAULT_INPUT");
    expect(src).not.toContain("sr-only");
    expect(src).not.toMatch(/accentColor/);
  });
});

describe("the phone bar (V3MobileDock) on the ds look", () => {
  it("knows the contact page, English and localized, and nothing else", () => {
    for (const p of [
      "/contact",
      "/contact/",
      "/hy/contact",
      "/ru/contact",
      "/es/contact/",
    ])
      expect(isContactPath(p), p).toBe(true);
    for (const p of [
      "/",
      "/contact-us",
      "/practice-areas/car-accidents",
      "/blog/contact",
      "/fr/contact",
      null,
      undefined,
    ]) {
      expect(isContactPath(p as string | null | undefined), String(p)).toBe(
        false,
      );
    }
  });

  it("on a car page it has the call button and the consultation link", () => {
    mockPath = "/practice-areas/car-accidents";
    const html = renderToStaticMarkup(createElement(V3MobileDock));
    expect(html).toContain('class="ds-phone-bar"');
    expect(html).toContain("ds-phone-bar-call");
    expect(html).toContain('href="/contact"');
    expect(html).toContain("Free consultation");
    expect(html).not.toContain("v3-dock");
  });

  it("on /contact it has the call button only, no consultation link", () => {
    mockPath = "/contact";
    const html = renderToStaticMarkup(createElement(V3MobileDock));
    expect(html).toContain("ds-phone-bar--call-only");
    expect(html).toContain("ds-phone-bar-call");
    expect(html).not.toContain("Free consultation");
    expect(html).not.toContain('href="/contact"');
    expect((html.match(/<a /g) ?? []).length).toBe(1);
  });

  it("the consultation link still goes to the page's own form when there is one", () => {
    const calls: string[] = [];
    const form = {
      scrollIntoView: () => calls.push("scroll"),
      querySelector: () => ({ focus: () => calls.push("focus") }),
    };
    const doc = {
      getElementById: (id: string) => (id === PAGE_FORM_ID ? form : null),
    } as unknown as Document;
    let prevented = false;
    goToPageForm({ preventDefault: () => (prevented = true) } as never, doc);
    expect(prevented).toBe(true);
    expect(calls).toEqual(["scroll", "focus"]);
    prevented = false;
    goToPageForm(
      { preventDefault: () => (prevented = true) } as never,
      { getElementById: () => null } as unknown as Document,
    );
    expect(prevented).toBe(false);
  });
});
