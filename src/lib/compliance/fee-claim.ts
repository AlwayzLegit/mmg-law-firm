/**
 * California Business and Professions Code section 6157.2(d): an advertisement
 * that says there is no fee without a recovery must also say whether the
 * client pays costs. The firm's terms, as the site states them elsewhere, are
 * "No recovery, no attorney fees or case expenses" (OPS-667).
 *
 * Location page text lives in the database and was seeded with the short form
 * "no fee unless we win". This rewrites that claim, wherever it appears in
 * stored text, into the full one before it reaches a page, its meta
 * description or its structured data, so a row edited or seeded later cannot
 * publish the short form again. Text that already names costs is left alone.
 */
const SHORT_FEE_CLAIM =
  /\b(?:([Tt])here (?:is|'s) )?([Nn])o (?:attorney )?fees? unless (we win|we recover|there is a recovery|there's a recovery)\b/g;

export function withCostsDisclosure(text: string): string;
export function withCostsDisclosure(text: string | null): string | null;
export function withCostsDisclosure(text: string | null | undefined): string | null | undefined;
export function withCostsDisclosure(text: string | null | undefined): string | null | undefined {
  if (!text) return text;
  return text.replace(
    SHORT_FEE_CLAIM,
    (_m, t: string | undefined, n: string, condition: string) =>
      `${t ? `${t}here are n` : `${n}`}o attorney fees or case costs unless ${condition}`,
  );
}

/** True when the text still makes the short claim (for tests and content checks). */
export function makesShortFeeClaim(text: string | null | undefined): boolean {
  if (!text) return false;
  SHORT_FEE_CLAIM.lastIndex = 0;
  const found = SHORT_FEE_CLAIM.test(text);
  SHORT_FEE_CLAIM.lastIndex = 0;
  return found;
}
