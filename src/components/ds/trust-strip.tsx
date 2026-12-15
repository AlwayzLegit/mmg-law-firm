/** A row of short statements under the hero. The words come from the caller. */
export function TrustStrip({
  items,
  label,
}: {
  items: readonly string[];
  /** The accessible name of the list, in the page's language. */
  label: string;
}) {
  return (
    <ul className="ds-trust" aria-label={label}>
      {items.map((t) => (
        <li key={t} className="ds-trust-item">
          {t}
        </li>
      ))}
    </ul>
  );
}
