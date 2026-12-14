import type { ReactNode } from "react";

export type AccordionItem = {
  summary: string;
  body: ReactNode;
  /** Preview only: open on first render. */
  open?: boolean;
};

/**
 * Native details and summary: no script, keyboard and screen reader support
 * come from the browser. The plus and minus are drawn in CSS.
 */
export function Accordion({ items }: { items: readonly AccordionItem[] }) {
  return (
    <div className="ds-accordion">
      {items.map((item) => (
        <details
          key={item.summary}
          className="ds-accordion-item"
          open={item.open}
        >
          <summary className="ds-accordion-summary">{item.summary}</summary>
          <div className="ds-accordion-body">{item.body}</div>
        </details>
      ))}
    </div>
  );
}
