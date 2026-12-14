import type { ReactNode } from "react";

import { Eyebrow } from "./eyebrow";
import { Heading, type HeadingLevel } from "./heading";

/**
 * The page opener (OPS-657): eyebrow, heading, a lead line, the actions and a
 * photo beside them. `tone` is ink (the home page and landings) or ivory (the
 * practice pages).
 *
 * The photo is the caller's image element, with its width, height and alt text
 * (for example `V3Img`), so the layout never shifts and the page that owns the
 * hero decides whether it loads first. Words come from props; nothing here is
 * a promise, a result or a credential.
 */
export function Hero({
  tone = "ink",
  eyebrow,
  title,
  headingLevel = 1,
  lead,
  actions,
  note,
  photo,
}: {
  tone?: "ink" | "ivory";
  eyebrow?: ReactNode;
  title: ReactNode;
  /** A page has one level 1 heading; pass 2 where the page already has one. */
  headingLevel?: HeadingLevel;
  lead?: ReactNode;
  /** Buttons: at most one primary and one secondary. */
  actions?: ReactNode;
  /** A short line under the actions, for example the fee note. */
  note?: ReactNode;
  photo?: ReactNode;
}) {
  const onDark = tone === "ink";
  return (
    <section className={`ds-hero ds-hero--${tone}`}>
      <div className="ds-hero-inner">
        <div className="ds-hero-copy">
          {eyebrow ? <Eyebrow onDark={onDark}>{eyebrow}</Eyebrow> : null}
          <Heading level={headingLevel} look={1} onDark={onDark}>
            {title}
          </Heading>
          {lead ? <p className="ds-hero-lead">{lead}</p> : null}
          {actions ? <div className="ds-hero-actions">{actions}</div> : null}
          {note ? <p className="ds-hero-note">{note}</p> : null}
        </div>
        {photo ? <div className="ds-hero-photo">{photo}</div> : null}
      </div>
    </section>
  );
}
