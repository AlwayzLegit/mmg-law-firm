import { createElement, type ReactNode } from "react";

export type HeadingLevel = 1 | 2 | 3;

/**
 * The document level (`level`) is set apart from the size (`look`): a page
 * keeps its outline while a section heading can read as a smaller one.
 * `look` defaults to `level`.
 */
export function Heading({
  level,
  look,
  onDark,
  children,
}: {
  level: HeadingLevel;
  look?: HeadingLevel;
  onDark?: boolean;
  children: ReactNode;
}) {
  const cls = [
    "ds-heading",
    `ds-heading--${look ?? level}`,
    onDark ? "ds-heading--on-dark" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return createElement(`h${level}`, { className: cls }, children);
}
