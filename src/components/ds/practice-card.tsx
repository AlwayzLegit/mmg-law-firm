import type { ReactNode } from "react";

import { Heading, type HeadingLevel } from "./heading";

/**
 * A practice area card: a thin outline icon in the accent colour (no fill),
 * a title and a line of text. Pass an outline icon, for example from
 * lucide-react with `strokeWidth={1.25}`.
 */
export function PracticeCard({
  icon,
  title,
  headingLevel = 3,
  children,
}: {
  icon: ReactNode;
  title: string;
  headingLevel?: HeadingLevel;
  children: ReactNode;
}) {
  return (
    <article className="ds-card">
      <span className="ds-card-icon" aria-hidden="true">
        {icon}
      </span>
      <Heading level={headingLevel} look={3}>
        {title}
      </Heading>
      <p className="ds-card-body">{children}</p>
    </article>
  );
}
