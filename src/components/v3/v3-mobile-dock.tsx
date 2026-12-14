"use client";

import Link from "next/link";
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

/** Persistent tap-to-call + consultation dock on small screens. */
export function V3MobileDock() {
  return (
    <div role="region" aria-label="Quick contact" className="v3-dock">
      <a href={`tel:${FIRM.phoneTel}`} className="v3-dock-call">
        <svg width="18" height="18" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M231.88,175.08A56.26,56.26,0,0,1,176,224C96.6,224,32,159.4,32,80A56.26,56.26,0,0,1,80.92,24.12a16,16,0,0,1,16.62,9.52l21.12,47.15,0,.12A16,16,0,0,1,117.39,96c-.18.27-.37.52-.57.77L96,121.45c7.49,15.22,23.41,31,38.83,38.51l24.34-20.71a8.12,8.12,0,0,1,.75-.56,16,16,0,0,1,15.17-1.4l.13.06,47.11,21.11A16,16,0,0,1,231.88,175.08Z" />
        </svg>
        Call
      </a>
      <Link href="/contact" className="v3-dock-consult" onClick={(e) => goToPageForm(e)}>
        Free consultation
      </Link>
    </div>
  );
}
