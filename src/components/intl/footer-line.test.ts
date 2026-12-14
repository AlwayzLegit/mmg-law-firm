import { describe, expect, it } from "vitest";

import { getDictionary } from "@/lib/i18n";
import { ROUTED_LOCALES } from "@/lib/i18n/config";

import { copyrightLine } from "./footer-line";

/**
 * OPS-644. The localized footer printed the founding year with no word before
 * it ("MMG Law Firm. 2018."). Each language now carries "Established {year}".
 */

const LEGAL = "MMG Law Firm";

const EXPECTED = {
  hy: "© 2026 MMG Law Firm. Հիմնադրվել է 2018 թվականին։ Բոլոր իրավունքները պաշտպանված են։",
  ru: "© 2026 MMG Law Firm. Основана в 2018 году. Все права защищены.",
  es: "© 2026 MMG Law Firm. Fundada en 2018. Todos los derechos reservados.",
} as const;

describe("copyrightLine", () => {
  it.each(Object.entries(EXPECTED))(
    "%s: the exact line, with the phrase and the year",
    (locale, line) => {
      const t = getDictionary(locale as keyof typeof EXPECTED);
      expect(copyrightLine(t, 2026, 2018, LEGAL)).toBe(line);
    },
  );

  it("covers every routed locale", () => {
    expect([...ROUTED_LOCALES].sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(ROUTED_LOCALES)(
    "%s: never prints the year as a bare fragment",
    (locale) => {
      const line = copyrightLine(getDictionary(locale), 2026, 2018, LEGAL);
      expect(line).not.toContain(". 2018.");
      expect(line).not.toMatch(/\{\w+\}/);
      expect(line).toContain("2018");
    },
  );

  it("English keeps the wording of the main footer", () => {
    expect(copyrightLine(getDictionary("en"), 2026, 2018, LEGAL)).toBe(
      "© 2026 MMG Law Firm. Established 2018. All rights reserved.",
    );
  });

  it.each(["en", ...ROUTED_LOCALES] as const)(
    "%s: with no founding year the phrase is left out and there is no double space",
    (locale) => {
      const t = getDictionary(locale);
      for (const founded of [null, undefined, 0]) {
        const line = copyrightLine(t, 2026, founded, LEGAL);
        expect(line).toBe(`© 2026 ${LEGAL}. ${t.footer.rights}`);
        expect(line).not.toContain("  ");
        expect(line).not.toContain(t.footer.established.replace("{year}", ""));
      }
    },
  );

  it("takes the year and the firm name it is given", () => {
    const t = getDictionary("es");
    expect(copyrightLine(t, 2030, 1999, "Otro Bufete")).toBe(
      "© 2030 Otro Bufete. Fundada en 1999. Todos los derechos reservados.",
    );
  });
});
