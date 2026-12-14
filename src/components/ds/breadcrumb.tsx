import Link from "next/link";

export type Crumb = { label: string; href?: string };

/** A breadcrumb trail. The last item is the current page: no link, `aria-current`. */
export function Breadcrumb({
  items,
  label,
}: {
  items: readonly Crumb[];
  /** The accessible name of the navigation, in the page's language. */
  label: string;
}) {
  return (
    <nav aria-label={label} className="ds-breadcrumb">
      <ol className="ds-breadcrumb-list">
        {items.map((item, i) => {
          const last = i === items.length - 1;
          return (
            <li key={item.label} className="ds-breadcrumb-item">
              {last || !item.href ? (
                <span aria-current={last ? "page" : undefined}>
                  {item.label}
                </span>
              ) : (
                <Link href={item.href}>{item.label}</Link>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
