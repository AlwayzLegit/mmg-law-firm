import Link from "next/link";
import type { ReactNode } from "react";

import { Button } from "./button";

export type HeaderLink = { label: string; href: string; current?: boolean };

/**
 * The ink site header (OPS-657): wordmark, a short row of links, the phone
 * number and one call to action. Below 900px the links fold into a native
 * `details` menu, so it opens with no script and works before the page's
 * JavaScript has loaded.
 *
 * Everything comes from props. Callers pass the phone from `FIRM` in
 * `src/lib/constants.ts` and the wordmark as an image with its width, height
 * and alt text (for example `V3Img`). No live page uses this yet: the live
 * headers are `v3-header.tsx` and `intl-header.tsx` until OPS-643.
 */
export function SiteHeader({
  homeHref,
  logo,
  links,
  navLabel,
  menuLabel,
  phone,
  phoneTel,
  cta,
}: {
  homeHref: string;
  /** The wordmark image. Its alt text names the firm. */
  logo: ReactNode;
  links: readonly HeaderLink[];
  /** Names the link row for screen readers, in the page's language. */
  navLabel: string;
  /** The word on the small screen menu button, for example "Menu". */
  menuLabel: string;
  /** The number as displayed, for example `FIRM.phone`. */
  phone: string;
  /** The number for `tel:`, for example `FIRM.phoneTel`. */
  phoneTel: string;
  cta: { label: string; href: string };
}) {
  const items = links.map((l) => (
    <li key={`${l.href}-${l.label}`}>
      <Link
        href={l.href}
        className="ds-header-link"
        aria-current={l.current ? "page" : undefined}
      >
        {l.label}
      </Link>
    </li>
  ));
  return (
    <header className="ds-header">
      <div className="ds-header-inner">
        <Link href={homeHref} className="ds-header-logo">
          {logo}
        </Link>
        <nav aria-label={navLabel} className="ds-header-nav">
          <ul>{items}</ul>
        </nav>
        <div className="ds-header-actions">
          <a href={`tel:${phoneTel}`} className="ds-header-phone">
            {phone}
          </a>
          <Button href={cta.href} variant="on-dark" small>
            {cta.label}
          </Button>
        </div>
        <details className="ds-header-menu">
          <summary className="ds-header-menu-button">{menuLabel}</summary>
          <nav aria-label={navLabel} className="ds-header-menu-panel">
            <ul>{items}</ul>
            <a href={`tel:${phoneTel}`} className="ds-header-phone">
              {phone}
            </a>
            <Button href={cta.href} variant="on-dark" fullWidth>
              {cta.label}
            </Button>
          </nav>
        </details>
      </div>
    </header>
  );
}
