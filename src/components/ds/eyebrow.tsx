import type { ReactNode } from "react";

/**
 * A short rule and a small label. Inside `lang="hy"` the label is not
 * uppercased and not tracked (see ds.css); the rule stays.
 */
export function Eyebrow({
  onDark,
  children,
}: {
  onDark?: boolean;
  children: ReactNode;
}) {
  return (
    <p className={onDark ? "ds-eyebrow ds-eyebrow--on-dark" : "ds-eyebrow"}>
      <span className="ds-eyebrow-rule" aria-hidden="true" />
      {children}
    </p>
  );
}
