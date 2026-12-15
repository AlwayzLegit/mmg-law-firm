import Link from "next/link";
import type { ReactNode } from "react";

import { DISCLAIMERS, FIRM, FIRM_FULL_ADDRESS } from "@/lib/constants";

import { Button } from "./button";

export type FooterLink = { label: string; href: string; hrefLang?: string };
export type FooterColumn = { title: string; links: readonly FooterLink[] };
export type FooterLanguage = {
  /** The language's own name, for example "Հայերեն". */
  label: string;
  href: string;
  /** The language code, for `lang` and `hreflang`. */
  code: string;
  current?: boolean;
};

/**
 * The ink site footer (OPS-657). The firm's name, phone, email, address, the
 * attorney's name and bar number are read from `src/lib/constants.ts` here and
 * nowhere typed. The "Attorney Advertising" label and the four disclaimers are
 * printed word for word from `DISCLAIMERS`, in English, inside `lang="en"`;
 * a localized page passes `noticesIntro` to say so in its own language.
 *
 * The language links are spaced apart with a tap target each. No live page
 * uses this yet: the live footers are `v3-footer.tsx` and `intl-footer.tsx`
 * until OPS-643.
 */
export function SiteFooter({
  logo,
  hoursLabel,
  hours,
  languagesLabel,
  languages,
  cta,
  columns,
  attorneyAdvertisingLabel,
  noticesIntro,
  bottomLine,
}: {
  /** The wordmark image, with width, height and alt text. */
  logo: ReactNode;
  hoursLabel: string;
  /** The office hours in the page's language. */
  hours: string;
  languagesLabel: string;
  languages: readonly FooterLanguage[];
  cta: { label: string; href: string };
  columns: readonly FooterColumn[];
  /** Localized pages only: "Attorney Advertising." in the page's language. */
  attorneyAdvertisingLabel?: string;
  /** Localized pages only: the line that says the notices are in English. */
  noticesIntro?: string;
  /** The copyright line, already put together by the caller. */
  bottomLine: string;
}) {
  return (
    <footer className="ds-footer">
      <div className="ds-footer-inner">
        <div className="ds-footer-top">
          <div className="ds-footer-firm">
            <div className="ds-footer-logo">{logo}</div>
            <a href={`tel:${FIRM.phoneTel}`} className="ds-footer-phone">
              {FIRM.phone}
            </a>
            <address className="ds-footer-address">
              {FIRM_FULL_ADDRESS}
              <br />
              {hoursLabel}: {hours}
            </address>
            <a href={`mailto:${FIRM.email}`} className="ds-footer-link">
              {FIRM.email}
            </a>
            <Button href={cta.href} variant="on-dark">
              {cta.label}
            </Button>
          </div>

          {columns.map((col) => (
            <nav
              key={col.title}
              aria-label={col.title}
              className="ds-footer-col"
            >
              <p className="ds-footer-title">{col.title}</p>
              <ul>
                {col.links.map((l) => (
                  <li key={`${l.href}-${l.label}`}>
                    <Link
                      href={l.href}
                      hrefLang={l.hrefLang}
                      className="ds-footer-link"
                    >
                      {l.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </nav>
          ))}

          <nav aria-label={languagesLabel} className="ds-footer-col">
            <p className="ds-footer-title">{languagesLabel}</p>
            <ul className="ds-footer-langs">
              {languages.map((l) => (
                <li key={l.code}>
                  <Link
                    href={l.href}
                    hrefLang={l.code}
                    lang={l.code}
                    aria-current={l.current ? "true" : undefined}
                    className="ds-footer-lang"
                  >
                    {l.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        </div>

        <div className="ds-footer-legal">
          {attorneyAdvertisingLabel || noticesIntro ? (
            <p>
              {attorneyAdvertisingLabel ? (
                <strong>{attorneyAdvertisingLabel}</strong>
              ) : null}{" "}
              {noticesIntro}
            </p>
          ) : null}
          <div lang="en">
            <p>
              <strong>Attorney Advertising.</strong> {DISCLAIMERS.advertising}{" "}
              The attorney responsible for this advertisement is{" "}
              {FIRM.attorneyName}, California State Bar No. {FIRM.barNumber},{" "}
              {FIRM_FULL_ADDRESS}.
            </p>
            <p>{DISCLAIMERS.general}</p>
            <p>{DISCLAIMERS.results}</p>
            <p>{DISCLAIMERS.testimonial}</p>
          </div>
        </div>

        <div className="ds-footer-bottom">
          <p>{bottomLine}</p>
          <p lang="en">California State Bar #{FIRM.barNumber}</p>
        </div>
      </div>
    </footer>
  );
}
