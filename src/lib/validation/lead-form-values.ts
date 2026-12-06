/** Input: what the form holds before submission. Declared explicitly rather
 *  than via z.input — preprocess() collapses input types to `unknown`,
 *  which doesn't play nicely with react-hook-form's `field.value` typing.
 *
 *  Kept free of Zod so client components can import it cheaply; the schema
 *  itself lives in `./lead` and is loaded on demand by `lazyLeadResolver`. */
export type LeadFormValues = {
  full_name: string;
  email?: string;
  phone: string;
  preferred_contact?: "phone" | "email" | "text";
  practice_area?: string;
  county_slug?: string;
  city_slug?: string;
  incident_date?: string;
  description?: string;
  has_attorney?: boolean;
  consent_contact: boolean;
  /** Honeypot (MMG-11). A name no autofill profile maps; see HONEYPOT_FIELD. */
  hp_q7?: string;
  /** Milliseconds from the form appearing to the submit (MMG-11). */
  elapsed_ms?: number;
  turnstileToken: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  gclid?: string;
  referrer?: string;
  source_url?: string;
  landing_url?: string;
  locale?: string;
};

export const leadFormDefaults: LeadFormValues = {
  full_name: "",
  email: undefined,
  phone: "",
  preferred_contact: "phone",
  practice_area: undefined,
  county_slug: undefined,
  city_slug: undefined,
  incident_date: undefined,
  description: undefined,
  has_attorney: false,
  consent_contact: false,
  hp_q7: "",
  turnstileToken: "",
};

/**
 * The honeypot's field name (MMG-11). It was "company", which browser and
 * password manager autofill fill for real people, who were then stored as spam
 * with no notification. This name matches no autofill profile. Keep it in step
 * with the `hp_q7` key above and in LeadSchema.
 */
export const HONEYPOT_FIELD = "hp_q7" as const;

/**
 * Attributes for the honeypot input: no autofill (browsers and the common
 * password managers), out of the tab order, hidden from assistive technology.
 */
export const HONEYPOT_INPUT_PROPS = {
  type: "text",
  tabIndex: -1,
  autoComplete: "off",
  "aria-hidden": true,
  "data-1p-ignore": "true",
  "data-lpignore": "true",
  "data-bwignore": "true",
  "data-form-type": "other",
} as const;

