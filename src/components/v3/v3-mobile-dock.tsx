"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { MouseEvent } from "react";

import { FIRM } from "@/lib/constants";

/** The lead form's id on pages that carry one in the hero (car, truck, motorcycle, delivery, contact). */
export const PAGE_FORM_ID = "v3-form";

/**
 * On a page that already shows the lead form, "Free consultation" takes the
 * visitor to it instead of loading /contact (OPS-666: an ad click should stay
 * on the page it landed on). Without the form, or without script, the link
 * goes to /contact as before.
 */
export function goToPageForm(event: MouseEvent<HTMLAnchorElement>, doc: Document = document): void {
  const form = doc.getElementById(PAGE_FORM_ID);
  if (!form) return;
  event.preventDefault();
  form.scrollIntoView({ behavior: "smooth", block: "center" });
  const first = form.querySelector<HTMLElement>("input:not([type=hidden]):not([tabindex='-1']), textarea");
  first?.focus({ preventScroll: true });
}

/**
 * The contact page, in English or in a localized form (/hy/contact,
 * /ru/contact, /es/contact). The page holds the lead form itself, so the dock
 * shows the call button only there (OPS-689).
 */
export function isContactPath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return /^(?:\/(?:hy|ru|es))?\/contact\/?$/.test(pathname);
}

/**
 * Persistent tap-to-call + consultation dock on small screens, on the design
 * system's phone bar look (ds.css, OPS-657). It stays a client part, not the
 * server PhoneBar, because "Free consultation" scrolls to the page's own form
 * (goToPageForm) and the bar needs the path to leave the consult link out on
 * /contact. While a ds field or the consent box has focus, ds.css hides it.
 */
export function V3MobileDock() {
  const callOnly = isContactPath(usePathname());
  return (
    <div
      role="region"
      aria-label="Quick contact"
      className={callOnly ? "ds-phone-bar ds-phone-bar--call-only" : "ds-phone-bar"}
    >
      <a href={`tel:${FIRM.phoneTel}`} className="ds-phone-bar-call">
        <svg width="18" height="18" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M231.88,175.08A56.26,56.26,0,0,1,176,224C96.6,224,32,159.4,32,80A56.26,56.26,0,0,1,80.92,24.12a16,16,0,0,1,16.62,9.52l21.12,47.15,0,.12A16,16,0,0,1,117.39,96c-.18.27-.37.52-.57.77L96,121.45c7.49,15.22,23.41,31,38.83,38.51l24.34-20.71a8.12,8.12,0,0,1,.75-.56,16,16,0,0,1,15.17-1.4l.13.06,47.11,21.11A16,16,0,0,1,231.88,175.08Z" />
        </svg>
        Call
      </a>
      {callOnly ? null : (
        <Link href="/contact" className="ds-phone-bar-consult" onClick={(e) => goToPageForm(e)}>
          Free consultation
        </Link>
      )}
    </div>
  );
}
