import Link from "next/link";
import type { ButtonHTMLAttributes, ReactNode } from "react";

export type ButtonVariant =
  | "primary"
  | "secondary"
  | "on-dark"
  | "ghost-on-dark";

type Common = {
  variant?: ButtonVariant;
  /** Small is 44px tall; the default is at least 48px. */
  small?: boolean;
  fullWidth?: boolean;
  /** Preview only: shows a state without a pointer or keyboard. */
  forceState?: "hover" | "focus";
  className?: string;
  children: ReactNode;
};

export type ButtonProps = Common &
  (
    | ({ href?: undefined } & Omit<
        ButtonHTMLAttributes<HTMLButtonElement>,
        "className" | "children"
      >)
    | { href: string }
  );

export function buttonClass({
  variant = "primary",
  small,
  fullWidth,
  forceState,
  className,
}: Pick<
  Common,
  "variant" | "small" | "fullWidth" | "forceState" | "className"
>): string {
  return [
    "ds-button",
    `ds-button--${variant}`,
    small ? "ds-button--small" : "",
    fullWidth ? "ds-button--full" : "",
    forceState ? `is-${forceState}` : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** A button, or a link that looks like one when `href` is given. */
export function Button(props: ButtonProps) {
  const { variant, small, fullWidth, forceState, className, children } = props;
  const cls = buttonClass({ variant, small, fullWidth, forceState, className });
  if ("href" in props && props.href !== undefined) {
    return (
      <Link href={props.href} className={cls}>
        {children}
      </Link>
    );
  }
  const {
    variant: _v,
    small: _s,
    fullWidth: _f,
    forceState: _fs,
    className: _c,
    children: _ch,
    ...rest
  } = props as Common & ButtonHTMLAttributes<HTMLButtonElement>;
  void [_v, _s, _f, _fs, _c, _ch];
  return (
    <button type="button" {...rest} className={cls}>
      {children}
    </button>
  );
}
