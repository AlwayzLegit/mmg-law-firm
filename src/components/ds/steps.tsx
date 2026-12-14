import type { ReactNode } from "react";

export type Step = { title: string; body?: ReactNode };

/** Numbered steps in an ordered list; the numbers come from a CSS counter. */
export function Steps({ steps }: { steps: readonly Step[] }) {
  return (
    <ol className="ds-steps">
      {steps.map((s) => (
        <li key={s.title} className="ds-step">
          <span className="ds-step-title">{s.title}</span>
          {s.body ? <span className="ds-step-body">{s.body}</span> : null}
        </li>
      ))}
    </ol>
  );
}
