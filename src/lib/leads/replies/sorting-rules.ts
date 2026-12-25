/**
 * Sorting, the rules (docs/lead-replies.md). Every new enquiry is put in one of three classes:
 *
 *   spam       spam or a test entry. Status spam, no note, reversible in the admin.
 *   important  a person must approve any reply. One or more reasons from the closed list below.
 *   simple     everything else.
 *
 * Rules run first and always. The model runs second (sorting.ts) and may only ADD a reason or
 * call an enquiry spam when the rules found nothing: it can never remove a reason a rule found.
 * When in doubt a rule flags: the cost of a wrong flag is one extra look by a person, the cost
 * of a missed one is a reply that should have been read first.
 *
 * Pure functions, no I/O, each rule with its own test.
 */

export const IMPORTANT_REASONS = [
  "has_attorney",
  "deadline",
  "old_incident",
  "death",
  "minor",
  "government",
  "outside_practice",
  "not_english",
] as const;
export type ImportantReason = (typeof IMPORTANT_REASONS)[number];

export const SPAM_REASONS = ["automated", "test_entry", "advertising", "gibberish"] as const;
export type SpamReason = (typeof SPAM_REASONS)[number];

export type SortReason = ImportantReason | SpamReason;

/** What a person reads beside a flagged enquiry. */
export const REASON_LABELS: Record<SortReason, string> = {
  has_attorney: "Says they already have an attorney",
  deadline: "Mentions a deadline, a filing date or court papers",
  old_incident: "The incident is more than 18 months old",
  death: "Mentions a death",
  minor: "Involves a minor",
  government: "Involves a government body",
  outside_practice: "Looks outside the firm's practice areas (a decline)",
  not_english: "Not written in English",
  automated: "Filled in by a script (hidden field or sent too fast)",
  test_entry: "A test entry",
  advertising: "Advertising or a sales pitch",
  gibberish: "No readable message",
};

export function isImportantReason(v: unknown): v is ImportantReason {
  return (IMPORTANT_REASONS as readonly string[]).includes(v as string);
}
export function isSpamReason(v: unknown): v is SpamReason {
  return (SPAM_REASONS as readonly string[]).includes(v as string);
}

export type SortInput = {
  fullName: string;
  email?: string | null;
  description?: string | null;
  /** The practice area slug the person picked, if any. */
  practiceArea?: string | null;
  /** YYYY-MM-DD as the form sends it. */
  incidentDate?: string | null;
  hasAttorney?: boolean | null;
  /** The language of the page the form was on. */
  locale?: string | null;
  /** The intake route's own spam test (honeypot, sent too fast). */
  automated?: boolean;
};

export type RulesVerdict =
  | { class: "spam"; reasons: SpamReason[] }
  | { class: "important"; reasons: ImportantReason[] }
  | { class: "simple"; reasons: [] };

export const OLD_INCIDENT_MONTHS = 18;

/** The date `months` calendar months before `now`, as YYYY-MM-DD (UTC). */
export function monthsBefore(now: Date, months: number): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, now.getUTCDate()));
  // Mar 31 minus 1 month must not roll into March again.
  const wantMonth = (((now.getUTCMonth() - months) % 12) + 12) % 12;
  if (d.getUTCMonth() !== wantMonth) d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
}

const WORD_NUMBERS: Record<string, number> = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  couple: 2, several: 3, few: 3, many: 3,
};

/** True when the incident date, or the words they wrote, put the incident past 18 months. */
export function isOldIncident(
  incidentDate: string | null | undefined,
  text: string,
  now: Date,
): boolean {
  if (incidentDate && /^\d{4}-\d{2}-\d{2}$/.test(incidentDate)) {
    if (incidentDate < monthsBefore(now, OLD_INCIDENT_MONTHS)) return true;
  }
  const years = /\b(\d{1,2}|two|three|four|five|six|seven|eight|nine|ten|a couple(?: of)?|couple(?: of)?|several|a few|few|many)\s+(?:years?|yrs?)\s+(?:ago|back)\b/i.exec(text);
  if (years) {
    const raw = years[1].toLowerCase().replace(/^a /, "").replace(/ of$/, "");
    const n = /^\d+$/.test(raw) ? Number(raw) : (WORD_NUMBERS[raw] ?? 0);
    if (n >= 2) return true;
  }
  const months = /\b(\d{1,3})\s+months?\s+(?:ago|back)\b/i.exec(text);
  if (months && Number(months[1]) > OLD_INCIDENT_MONTHS) return true;
  // "in 2021", "back in 2019", "since 2020": a year at least two before this one.
  for (const m of text.matchAll(/\b(?:in|of|since|from|during)\s+((?:19|20)\d{2})\b/gi)) {
    if (Number(m[1]) <= now.getUTCFullYear() - 2) return true;
  }
  return false;
}

const DEADLINE =
  /\b(deadlines?|statutes? of limitations?|time limit|filing dates?|file(?:d)? by|must file|have to file|need to file|due dates?|due by|court dates?|court hearing|hearing date|trial date|summons|subpoena|been served|was served|got served|served with|lawsuit (?:was )?filed|complaint (?:was )?filed|expires?|expiring|runs? out|running out of time|last day|days? left|weeks? left|months? left|tolling|claim form|notice of claim|before (?:it is|it's) too late)\b/i;

const DEATH =
  /\b(died|dies|dying|death|deceased|passed away|passed on|killed|fatal(?:ity|ly)?|wrongful death|funeral|burial|lost (?:my|our|his|her) (?:son|daughter|husband|wife|mother|father|mom|dad|brother|sister|child|baby|partner|spouse|fiance|fiancee)|did not survive|didn't survive|lost (?:his|her) life)\b/i;

const MINOR_WORDS =
  /\b(minors?|child(?:ren)?|kids?|bab(?:y|ies)|infants?|toddlers?|newborn|teen(?:ager)?s?|juvenile|underage|under ?age|under 18|my (?:little |young |minor )?(?:son|daughter|grandson|granddaughter|grandchild|niece|nephew|stepson|stepdaughter)|school ?(?:boy|girl)|(?:elementary|middle|high) school(?:er)?|student at (?:an? )?(?:elementary|middle|high) school|daycare|day care|preschool|kindergarten)\b/i;

function mentionsMinor(text: string): boolean {
  if (MINOR_WORDS.test(text)) return true;
  // "my 9 year old", "a 16-year-old", "age 12", "aged 7", "she is 15".
  for (const m of text.matchAll(/\b(\d{1,2})[\s-]*(?:years?|yrs?|yr|y\/?o)[\s-]*(?:old)?\b/gi)) {
    if (Number(m[1]) < 18) return true;
  }
  for (const m of text.matchAll(/\b(?:age|aged)\s+(\d{1,2})\b/gi)) {
    if (Number(m[1]) < 18) return true;
  }
  for (const m of text.matchAll(/\b(\d{1,2})\s+months?\s+old\b/gi)) {
    if (Number(m[1]) >= 0) return true;
  }
  return false;
}

const GOVERNMENT =
  /\b(city of|county of|state of|government|governmental|public entity|public agency|municipal(?:ity)?|city (?:bus|truck|vehicle|worker|employee|property|hall|council|street|sidewalk)|county (?:bus|truck|vehicle|worker|employee|property|jail|hospital)|police (?:car|cruiser|vehicle|suv|truck|motorcycle|chase|pursuit|brutality|misconduct|department|officer (?:hit|struck|ran|crashed|rear))|hit by (?:a |the )?(?:police|cop|sheriff|deputy)|(?:police|cop|sheriff|deputy) (?:hit|struck|ran|crashed|rear)|excessive force|sheriff'?s? (?:car|cruiser|vehicle|suv|truck|deputy|department)|highway patrol|chp|lapd|lasd|caltrans|cal trans|metro (?:bus|train|rail)|mta|metrolink|amtrak|school district|lausd|public school|school bus|usps|postal|post office|mail (?:truck|carrier)|federal|fbi|ice agents?|border patrol|military|army|navy|air force|marines|veterans affairs|va hospital|dmv|fire (?:department (?:truck|vehicle|engine)|truck|engine)|ambulance (?:hit|struck|ran|crashed|rear)|hit by (?:an |the )?ambulance|garbage truck|sanitation|public works|department of|state (?:trooper|vehicle|employee|park|hospital|prison)|jail|prison|inmate|correctional|parole|probation officer|housing authority|transit (?:authority|agency|bus)|park ranger|public (?:bus|transit|transportation|hospital|park|library|pool))\b/i;

const OUTSIDE_PRACTICE =
  /\b(divorce|custody|child support|alimony|spousal support|adoption|restraining order|immigration|visa|green card|asylum|deportation|citizenship|naturalization|criminal|arrested|arrest warrant|dui|dwi|felony|misdemeanor|expunge(?:ment)?|bail|bankruptcy|chapter (?:7|11|13)|foreclosure|debt (?:collector|collection|relief|settlement)|evict(?:ion|ed)?|landlord|tenant|lease dispute|security deposit|probate|living trust|estate plan(?:ning)?|write (?:a|my) will|power of attorney|conservatorship|guardianship|patent|trademark|copyright|tax(?:es)? (?:problem|debt|audit|return)|irs|business (?:formation|contract|dispute|partner)|incorporat(?:e|ion)|breach of contract|contract dispute|real estate (?:closing|transaction|dispute)|property line|hoa|small claims|traffic ticket|speeding ticket|parking ticket|defamation|slander|libel|social security (?:disability|benefits)|ssdi|unemployment (?:benefits|claim)|student loans?|lemon law|medical malpractice|malpractice|workers'? comp(?:ensation)?|class action|refund|scam(?:med)?|identity theft)\b/i;

/** Armenian or Cyrillic letters, or any other non-Latin script. */
const NON_LATIN = /[\u0370-\u03ff\u0400-\u052f\u0530-\u058f\u0590-\u06ff\u0900-\u097f\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g;

const SPANISH_WORDS = new Set([
  "el", "la", "los", "las", "un", "una", "que", "de", "del", "en", "y", "por", "para", "con",
  "mi", "me", "se", "lo", "su", "es", "fue", "tuve", "tengo", "necesito", "ayuda", "accidente",
  "carro", "coche", "abogado", "abogada", "gracias", "hola", "pero", "como", "cuando", "donde",
  "muy", "tambien", "también", "porque", "estoy", "estaba", "quiero", "puede", "pueden", "hace",
  "trabajo", "dolor", "seguro", "choque", "chocaron", "favor", "ustedes", "usted", "hablan",
  "español", "espanol", "mis", "nos", "al", "le", "ya", "si", "sí", "más", "mas", "esta", "está",
]);
const ENGLISH_WORDS = new Set([
  "the", "a", "an", "and", "of", "to", "in", "i", "my", "me", "was", "is", "it", "that", "for",
  "on", "with", "at", "by", "from", "have", "had", "he", "she", "they", "we", "you", "this",
  "need", "help", "accident", "car", "got", "hit", "injured", "hurt", "lawyer", "attorney",
  "please", "call", "insurance", "driver", "when", "what", "not", "but", "were", "been", "his", "her",
]);

/** True when the text they wrote is not in English, by its script or by its commonest words. */
export function isNotEnglish(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if ((clean.match(NON_LATIN) ?? []).length >= 3) return true;
  if (/[¿¡]/.test(clean)) return true;
  const words = clean.toLowerCase().match(/[\p{L}']+/gu) ?? [];
  if (words.length < 3) return false;
  let es = 0;
  let en = 0;
  for (const w of words) {
    if (SPANISH_WORDS.has(w)) es += 1;
    if (ENGLISH_WORDS.has(w)) en += 1;
  }
  return es >= 3 && es > en;
}

const TEST_NAME =
  /^(?:test(?:ing|er)?|asdf+|qwerty+|x{3,}|abc|foo|bar|foo bar|fake|n\/?a|none|null|undefined)(?:[\s._-]+(?:test(?:ing|er)?|user|name|lead|person|entry|account|\d+))*$/i;
const TEST_TEXT =
  /^(?:(?:this is|just|only)?\s*(?:a |an )?test(?:ing)?(?: (?:message|entry|lead|submission|enquiry|inquiry|form))?|testing (?:the )?(?:form|site|website)|please ignore(?: this)?|ignore(?: this)?|asdf+|qwerty+|x{3,}|lorem ipsum.*)[\s.!]*$/i;
const TEST_EMAIL_DOMAIN =
  /@(?:example\.(?:com|org|net)|test\.(?:com|test)|[a-z0-9.-]+\.(?:test|example|invalid|localhost)|mailinator\.com)$/i;

/** True for a test entry: a placeholder name, a "this is a test" message or a reserved test address. */
export function isTestEntry(input: Pick<SortInput, "fullName" | "email" | "description">): boolean {
  if (TEST_NAME.test(input.fullName.trim())) return true;
  if (input.description && TEST_TEXT.test(input.description.trim())) return true;
  if (input.email && TEST_EMAIL_DOMAIN.test(input.email.trim())) return true;
  return false;
}

/** The rules alone. Spam ends it; otherwise every reason that applies is listed. */
export function sortByRules(input: SortInput, now: Date = new Date()): RulesVerdict {
  if (input.automated) return { class: "spam", reasons: ["automated"] };
  if (isTestEntry(input)) return { class: "spam", reasons: ["test_entry"] };

  const text = (input.description ?? "").normalize("NFKC");
  const reasons: ImportantReason[] = [];
  if (input.hasAttorney === true) reasons.push("has_attorney");
  if (DEADLINE.test(text)) reasons.push("deadline");
  if (isOldIncident(input.incidentDate, text, now)) reasons.push("old_incident");
  if (DEATH.test(text) || input.practiceArea === "wrongful-death") reasons.push("death");
  if (mentionsMinor(text)) reasons.push("minor");
  if (GOVERNMENT.test(text)) reasons.push("government");
  if (OUTSIDE_PRACTICE.test(text)) reasons.push("outside_practice");
  const locale = (input.locale ?? "").toLowerCase();
  if (isNotEnglish(text) || (locale !== "" && locale !== "en")) reasons.push("not_english");

  return reasons.length > 0 ? { class: "important", reasons } : { class: "simple", reasons: [] };
}
