import Link from "next/link";
import type { ReactNode } from "react";

/** An inline link on the brand's accent. `onDark` switches to gold. */
export function TextLink({
  href,
  onDark,
  forceState,
  children,
}: {
  href: string;
  onDark?: boolean;
  /** Preview only. */
  forceState?: "hover" | "focus";
  children: ReactNode;
}) {
  const cls = [
    "ds-text-link",
    onDark ? "ds-text-link--on-dark" : "",
    forceState ? `is-${forceState}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <Link href={href} className={cls}>
      {children}
    </Link>
  );
}
