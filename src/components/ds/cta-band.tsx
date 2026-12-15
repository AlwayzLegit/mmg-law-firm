import { Button } from "./button";
import { Heading } from "./heading";

/**
 * The ink call to action band. Words, the phone number and the link all come
 * from props: callers pass `FIRM` values from `src/lib/constants.ts`, nothing
 * is typed here.
 */
export function CtaBand({
  heading,
  body,
  primaryLabel,
  primaryHref,
  phone,
  phoneTel,
  callLabel,
}: {
  heading: string;
  body: string;
  primaryLabel: string;
  primaryHref: string;
  /** The number as displayed, for example `FIRM.phone`. */
  phone: string;
  /** The number for `tel:`, for example `FIRM.phoneTel`. */
  phoneTel: string;
  /** The text before the number, already in the page's language. */
  callLabel: string;
}) {
  return (
    <section className="ds-cta" aria-label={heading}>
      <div className="ds-cta-inner">
        <Heading level={2} look={2} onDark>
          {heading}
        </Heading>
        <p className="ds-cta-body">{body}</p>
        <div className="ds-cta-actions">
          <Button href={primaryHref} variant="on-dark">
            {primaryLabel}
          </Button>
          <Button href={`tel:${phoneTel}`} variant="ghost-on-dark">
            {callLabel} {phone}
          </Button>
        </div>
      </div>
    </section>
  );
}
