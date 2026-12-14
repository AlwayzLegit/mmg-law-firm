import Link from "next/link";

/**
 * The call bar for small screens (OPS-657): tap to call, and a link to the
 * consultation form. It is fixed to the bottom of the screen below 768px and
 * gone above it.
 *
 * Two rules keep it off the form. On the page that holds the form itself (the
 * contact page) leave `consultHref` out: the bar then shows the call button
 * only, since a link to the page you are on is noise. And while a field or
 * the consent box of this system has focus, the bar steps aside (see ds.css),
 * so it never sits on the field being typed in or on the consent text.
 *
 * The number comes from props (`FIRM.phoneTel`). `inline` is for the preview
 * pages: it shows the bar in the page flow at any width.
 */
export function PhoneBar({
  label,
  phoneTel,
  callLabel,
  consultHref,
  consultLabel,
  inline,
}: {
  /** Names the bar for screen readers, for example "Quick contact". */
  label: string;
  /** The number for `tel:`, for example `FIRM.phoneTel`. */
  phoneTel: string;
  callLabel: string;
  /** Leave out on the page that holds the form. */
  consultHref?: string;
  consultLabel?: string;
  /** Preview only. */
  inline?: boolean;
}) {
  const withConsult = Boolean(consultHref && consultLabel);
  const cls = [
    "ds-phone-bar",
    withConsult ? "" : "ds-phone-bar--call-only",
    inline ? "ds-phone-bar--inline" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div role="region" aria-label={label} className={cls}>
      <a href={`tel:${phoneTel}`} className="ds-phone-bar-call">
        <svg
          width="18"
          height="18"
          viewBox="0 0 256 256"
          fill="currentColor"
          aria-hidden="true"
        >
          <path d="M231.88,175.08A56.26,56.26,0,0,1,176,224C96.6,224,32,159.4,32,80A56.26,56.26,0,0,1,80.92,24.12a16,16,0,0,1,16.62,9.52l21.12,47.15,0,.12A16,16,0,0,1,117.39,96c-.18.27-.37.52-.57.77L96,121.45c7.49,15.22,23.41,31,38.83,38.51l24.34-20.71a8.12,8.12,0,0,1,.75-.56,16,16,0,0,1,15.17-1.4l.13.06,47.11,21.11A16,16,0,0,1,231.88,175.08Z" />
        </svg>
        {callLabel}
      </a>
      {withConsult ? (
        <Link href={consultHref as string} className="ds-phone-bar-consult">
          {consultLabel}
        </Link>
      ) : null}
    </div>
  );
}
