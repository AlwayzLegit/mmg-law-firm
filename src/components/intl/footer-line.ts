import { fmt, type Dictionary } from "@/lib/i18n";

/**
 * The first line of the localized footer's bottom bar (OPS-644):
 * "© {year} {legalName}. {Established phrase}. {rights}".
 *
 * The founding year used to be printed with no word before it ("MMG Law
 * Firm. 2018."), which read like a typo on the Armenian, Russian and Spanish
 * pages. The phrase is one message per language with a named {year}
 * placeholder (`footer.established`), filled by fmt(); the year still comes
 * from the firm settings. With no founding year the phrase is left out and the
 * line has no double space.
 */
export function copyrightLine(
  t: Dictionary,
  year: number,
  founded: number | null | undefined,
  legalName: string,
): string {
  const established = founded
    ? ` ${fmt(t.footer.established, { year: founded })}`
    : "";
  return `© ${year} ${legalName}.${established} ${t.footer.rights}`;
}
