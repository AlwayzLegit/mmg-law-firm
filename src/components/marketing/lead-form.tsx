"use client";

import {
  ATTRIBUTION_FIELDS,
  readAttributionInBrowser,
} from "@/lib/analytics/attribution";
import * as React from "react";
import Link from "next/link";
import { useForm } from "react-hook-form";
import {
  lazyLeadResolver,
  preloadLeadValidation,
} from "@/lib/validation/lazy-lead-resolver";
import {
  HONEYPOT_FIELD,
  HONEYPOT_INPUT_PROPS,
  leadFormDefaults,
  type LeadFormValues,
} from "@/lib/validation/lead-form-values";
import {
  ArrowRight,
  CheckCircle2,
  Mail,
  Phone,
  ShieldCheck,
  User,
} from "lucide-react";
import { toast } from "sonner";

import { Button, buttonVariants } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { FIRM, TCPA_CONSENT_TEXT } from "@/lib/constants";
import { PRACTICE_AREA_OPTIONS } from "@/lib/data/practice-area-options";
import { TIER_1_LOCATIONS } from "@/lib/data/locations";
import { track } from "@/lib/analytics/track";
import { recordStoredLead } from "@/lib/analytics/stored-lead";
import { useHydrated } from "@/lib/use-hydrated";
import { cn } from "@/lib/utils";

import { showConfirmation } from "@/components/marketing/show-confirmation";
import { Turnstile } from "./turnstile";

type LeadFormProps = {
  variant?: "compact" | "full";
  defaultPracticeArea?: string;
  defaultCitySlug?: string;
  defaultCountySlug?: string;
  headline?: string;
  description?: string;
  className?: string;
  /** Autofocus the first field. Only use where the form is the primary
   *  above-the-fold content (e.g. the dedicated /contact page) — never on
   *  embeds where it would yank the viewport down on load. */
  autoFocus?: boolean;
};

const DESCRIPTION_MAX = 500;

export function LeadForm({
  variant = "compact",
  defaultPracticeArea,
  defaultCitySlug,
  defaultCountySlug,
  headline = "Request a free consultation",
  description = "Tell us briefly what happened. We'll call you back within one business hour during office hours.",
  className,
  autoFocus = false,
}: LeadFormProps) {
  const isFull = variant === "full";

  // Validation (Zod + schema + phone parsing) loads on first focus; see
  // lazy-lead-resolver.ts.
  const hydrated = useHydrated();
  const form = useForm<LeadFormValues, unknown, LeadFormValues>({
    resolver: lazyLeadResolver,
    mode: "onBlur",
    defaultValues: {
      ...leadFormDefaults,
      practice_area: defaultPracticeArea ?? leadFormDefaults.practice_area,
      city_slug: defaultCitySlug ?? leadFormDefaults.city_slug,
      county_slug: defaultCountySlug ?? leadFormDefaults.county_slug,
    },
  });

  const [submitted, setSubmitted] = React.useState(false);

  // Funnel: fire once when the visitor first interacts, so we can measure
  // started → submitted (abandonment). No PII.
  const startedRef = React.useRef(false);
  const markStarted = React.useCallback(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    captureEvent("lead_form_started", { variant });
  }, [variant]);

  const handleTurnstileToken = React.useCallback(
    (token: string) => {
      form.setValue("turnstileToken", token);
    },
    [form],
  );

  // Capture page metadata client-side once.
  React.useEffect(() => {
    const attribution = readAttributionInBrowser();
    for (const k of ATTRIBUTION_FIELDS) {
      const v = attribution[k];
      if (v) form.setValue(k, v);
    }
  }, [form]);

  // Funnel step 2: the form was rendered (an impression). Combined with
  // $pageview (step 1), lead_form_started (step 3) and lead_submitted (step 4)
  // this gives a full visit → form-view → start → submit funnel. Fired once
  // per mount; no PII, just the variant + matter/location context.
  React.useEffect(() => {
    captureEvent("lead_form_viewed", {
      variant,
      practice_area: defaultPracticeArea ?? null,
      city_slug: defaultCitySlug ?? null,
      county_slug: defaultCountySlug ?? null,
    });
  }, [variant, defaultPracticeArea, defaultCitySlug, defaultCountySlug]);

  // MMG-11: when the form appeared in the browser, for the time-to-submit signal.
  const shownAt = React.useRef(0);
  React.useEffect(() => {
    shownAt.current = Date.now();
  }, []);

  async function onSubmit(values: LeadFormValues) {
    // Abort a hung request rather than leaving the user spinning indefinitely.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const elapsedMs = shownAt.current ? Date.now() - shownAt.current : undefined;
      const res = await fetch("/api/leads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // MMG-11: time from the form appearing to this submit, a spam signal.
        body: JSON.stringify({
          ...values,
          elapsed_ms: elapsedMs,
        }),
        signal: controller.signal,
      });

      if (res.status === 429) {
        toast.error(
          "You've sent several requests recently. Please wait a moment and try again — or call us directly.",
        );
        return;
      }

      if (!res.ok) {
        const data = await safeJson(res);
        if (data?.error === "validation-failed" && data.issues) {
          const issues = data.issues as Record<string, string[]>;
          for (const [field, messages] of Object.entries(issues)) {
            if (messages?.[0]) {
              form.setError(field as keyof LeadFormValues, {
                message: messages[0],
              });
            }
          }
          toast.error("Please check the highlighted fields.");
          return;
        }
        if (data?.error === "turnstile-failed") {
          toast.error(
            `Bot-protection failed to load. Please call us at ${FIRM.phone} or email ${FIRM.intakeEmail}.`,
          );
          return;
        }
        toast.error(
          "We couldn't submit your request. Please try again, or call us directly.",
        );
        return;
      }

      void recordStoredLead(res, { honeypot: values[HONEYPOT_FIELD], elapsedMs });
      setSubmitted(true);
      toast.success("We received your request — we'll be in touch shortly.");
      // PostHog conversion event. No PII — we never send name, phone, email,
      // or the incident description. Just the routing/attribution dimensions
      // marketing actually needs (which page, which practice area, source).
      captureEvent("lead_submitted", {
        variant,
        practice_area: values.practice_area || undefined,
        county_slug: values.county_slug || undefined,
        city_slug: values.city_slug || undefined,
        preferred_contact: values.preferred_contact || undefined,
        has_attorney: values.has_attorney ?? undefined,
      });
      form.reset(leadFormDefaults);
    } catch (err) {
      const aborted = err instanceof DOMException && err.name === "AbortError";
      toast.error(
        aborted
          ? `This is taking longer than expected. Please try again, or call us at ${FIRM.phone}.`
          : "Network error. Please try again, or call us directly.",
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  if (submitted) {
    return (
      <div
        ref={showConfirmation}
        tabIndex={-1}
        role="status"
        className={cn(
          "border-success/30 bg-card outline-none ring-success/10 relative overflow-hidden rounded-3xl border p-7 shadow-[0_40px_80px_-40px_rgba(18,23,27,0.25)] ring-1 md:p-9",
          className,
        )}
      >
        <div
          aria-hidden
          className="from-success/25 via-success/10 pointer-events-none absolute -top-24 -right-24 h-64 w-64 rounded-full bg-gradient-to-br to-transparent blur-3xl"
        />
        <span
          aria-hidden
          className="via-success absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-transparent to-transparent"
        />
        <div className="relative flex items-center gap-2.5">
          <span className="bg-success/15 text-success ring-success/5 inline-flex h-9 w-9 items-center justify-center rounded-full ring-4">
            <CheckCircle2 className="h-5 w-5" aria-hidden />
          </span>
          <p className="text-success text-xs font-semibold tracking-[0.22em] uppercase">
            Received
          </p>
        </div>
        <h3 className="font-display relative mt-5 text-2xl leading-tight font-medium tracking-tight md:text-3xl">
          Your request is in.
        </h3>
        <p className="text-muted-foreground relative mt-3 leading-relaxed">
          We&apos;ll call you back within one business hour during office hours.
          If your matter is urgent, please call us directly.
        </p>
        <div className="relative mt-7 flex flex-wrap gap-3">
          <a
            href={`tel:${FIRM.phoneTel}`}
            className={cn(
              buttonVariants({ size: "marketing" }),
              "gap-2 py-3.5",
            )}
          >
            <Phone className="h-4 w-4" aria-hidden />
            Call {FIRM.phone}
          </a>
          <button
            type="button"
            onClick={() => setSubmitted(false)}
            className={cn(
              buttonVariants({ variant: "outline", size: "marketing" }),
              "py-3.5",
            )}
          >
            Submit another
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "@container border-border/80 bg-card ring-border/30 relative overflow-hidden rounded-3xl border p-6 shadow-[0_40px_80px_-40px_rgba(18,23,27,0.28)] ring-1 sm:p-7 md:p-9",
        className,
      )}
    >
      {/* Decorative gradient corner — subtle premium-feeling */}
      <div
        aria-hidden
        className="via-primary/10 pointer-events-none absolute -top-24 -right-24 h-64 w-64 rounded-full bg-gradient-to-br from-[var(--color-gold-500)]/20 to-transparent blur-3xl"
      />
      <span
        aria-hidden
        className="absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-transparent via-[var(--color-gold-500)] to-transparent"
      />

      <div className="relative mb-7 flex items-start justify-between gap-3">
        <div>
          <p className="text-primary inline-flex items-center gap-2 text-xs font-semibold tracking-[0.22em] uppercase">
            <span className="inline-flex h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-gold-500)]" />
            Free consultation
          </p>
          <h3 className="font-display mt-3 text-2xl leading-tight font-medium tracking-tight md:text-3xl">
            {headline}
          </h3>
          <p className="text-muted-foreground mt-2.5 text-sm leading-relaxed">
            {description}
          </p>
        </div>
      </div>

      <Form {...form}>
        <form
          onSubmit={(e) => void form.handleSubmit(onSubmit)(e)}
          // Load the validation chunk as soon as the visitor engages.
          onFocus={() => void preloadLeadValidation().catch(() => {})}
          method="post"
          noValidate
          className="relative grid gap-6"
        >
          {/* Honeypot: hidden from users, catches naive bots. Real visitors
              never focus or fill this; a non-empty value is flagged as spam
              server-side. Its name maps to no autofill profile (MMG-11), and
              aria-hidden + tabIndex -1 keep it out of the AT and tab order. */}
          <div
            aria-hidden
            className="absolute -left-[9999px] h-0 w-0 overflow-hidden"
          >
            <label htmlFor="lead-hp-q7">Leave this field blank</label>
            <input
              id="lead-hp-q7"
              {...HONEYPOT_INPUT_PROPS}
              {...form.register(HONEYPOT_FIELD)}
            />
          </div>

          <div className="grid gap-6 @md:grid-cols-2">
            <FormField
              control={form.control}
              name="full_name"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="text-muted-foreground text-xs font-semibold tracking-[0.18em] uppercase">
                    Full name
                  </FormLabel>
                  <div className="relative mt-1.5">
                    <User
                      className="text-muted-foreground/60 group-focus-within:text-primary pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 transition-colors"
                      aria-hidden
                    />
                    <FormControl
                      as={Input}
                      autoComplete="name"
                      autoFocus={autoFocus}
                      placeholder="Jane Doe"
                      className="h-12 pl-10 text-base shadow-sm"
                      {...field}
                      onFocus={markStarted}
                    />
                  </div>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="phone"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="text-muted-foreground text-xs font-semibold tracking-[0.18em] uppercase">
                    Phone
                  </FormLabel>
                  <div className="relative mt-1.5">
                    <Phone
                      className="text-muted-foreground/60 pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2"
                      aria-hidden
                    />
                    <FormControl
                      as={Input}
                      type="tel"
                      autoComplete="tel"
                      placeholder="(555) 555-1234"
                      className="h-12 pl-10 text-base shadow-sm"
                      {...field}
                    />
                  </div>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>

          <FormField
            control={form.control}
            name="email"
            render={({ field }) => (
              <FormItem>
                <FormLabel className="text-muted-foreground text-xs font-semibold tracking-[0.18em] uppercase">
                  Email{" "}
                  <span className="text-muted-foreground font-normal normal-case">
                    (optional)
                  </span>
                </FormLabel>
                <div className="relative mt-1.5">
                  <Mail
                    className="text-muted-foreground/60 pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2"
                    aria-hidden
                  />
                  <FormControl
                    as={Input}
                    type="email"
                    autoComplete="email"
                    placeholder="you@example.com"
                    className="h-12 pl-10 text-base shadow-sm"
                    value={field.value ?? ""}
                    onChange={field.onChange}
                    onBlur={field.onBlur}
                    name={field.name}
                  />
                </div>
                <FormMessage />
              </FormItem>
            )}
          />

          {isFull ? (
            <>
              <div className="grid gap-6 @md:grid-cols-2">
                <FormField
                  control={form.control}
                  name="practice_area"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel className="text-muted-foreground text-xs font-semibold tracking-[0.18em] uppercase">
                        Type of matter
                      </FormLabel>
                      <FormControl
                        as={NativeSelect}
                        name={field.name}
                        selectRef={field.ref}
                        onBlur={field.onBlur}
                        value={field.value ?? ""}
                        onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
                          field.onChange(e.target.value || undefined)
                        }
                        placeholder="Select an option"
                        aria-label="Type of matter"
                        wrapperClassName="mt-1.5"
                        className="h-12 shadow-sm"
                      >
                        {PRACTICE_AREA_OPTIONS.map((p) => (
                          <option key={p.slug} value={p.slug}>
                            {p.name}
                          </option>
                        ))}
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="city_slug"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel className="text-muted-foreground text-xs font-semibold tracking-[0.18em] uppercase">
                        Where did it happen?
                      </FormLabel>
                      <FormControl
                        as={NativeSelect}
                        name={field.name}
                        selectRef={field.ref}
                        onBlur={field.onBlur}
                        value={field.value ?? ""}
                        onChange={(e: React.ChangeEvent<HTMLSelectElement>) => {
                          const v = e.target.value;
                          field.onChange(v || undefined);
                          const match = TIER_1_LOCATIONS.find(
                            (l) => l.citySlug === v,
                          );
                          if (match) {
                            form.setValue("county_slug", match.countySlug);
                          }
                        }}
                        placeholder="Pick a city"
                        aria-label="Where did it happen"
                        wrapperClassName="mt-1.5"
                        className="h-12 shadow-sm"
                      >
                        {TIER_1_LOCATIONS.map((l) => (
                          <option key={l.citySlug} value={l.citySlug}>
                            {l.cityName}
                          </option>
                        ))}
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
              <FormField
                control={form.control}
                name="incident_date"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className="text-muted-foreground text-xs font-semibold tracking-[0.18em] uppercase">
                      Date of incident{" "}
                      <span className="text-muted-foreground font-normal normal-case">
                        (if known)
                      </span>
                    </FormLabel>
                    <FormControl
                      as={Input}
                      type="date"
                      className="mt-1.5 h-12 text-base shadow-sm"
                      value={field.value ?? ""}
                      onChange={field.onChange}
                      onBlur={field.onBlur}
                      name={field.name}
                    />
                    <FormMessage />
                  </FormItem>
                )}
              />
            </>
          ) : null}

          <FormField
            control={form.control}
            name="description"
            render={({ field }) => (
              <FormItem>
                <FormLabel className="text-muted-foreground text-xs font-semibold tracking-[0.18em] uppercase">
                  What happened?
                </FormLabel>
                <FormControl
                  as={Textarea}
                  rows={4}
                  maxLength={DESCRIPTION_MAX}
                  placeholder="In a few sentences — type of incident, where, and how you're doing now."
                  className="mt-1.5 min-h-32 resize-none text-base leading-relaxed shadow-sm"
                  value={field.value ?? ""}
                  onChange={field.onChange}
                  onBlur={field.onBlur}
                  onFocus={markStarted}
                  name={field.name}
                />
                <div className="flex items-start justify-between gap-3">
                  <FormDescription className="text-xs">
                    Do not include sensitive medical details — we&apos;ll
                    discuss those securely after we connect.
                  </FormDescription>
                  <span
                    aria-hidden
                    className={cn(
                      "mt-1 flex-none text-xs tabular-nums",
                      (field.value ?? "").length >= DESCRIPTION_MAX
                        ? "text-destructive"
                        : "text-muted-foreground",
                    )}
                  >
                    {(field.value ?? "").length}/{DESCRIPTION_MAX}
                  </span>
                </div>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="consent_contact"
            render={({ field }) => (
              <FormItem className="group/consent border-border/80 bg-secondary/40 hover:border-primary/30 has-aria-checked-true:border-success/40 has-aria-checked-true:bg-success/5 relative flex flex-row items-start gap-3.5 rounded-2xl border p-4 transition-colors md:p-5">
                <span
                  aria-hidden
                  className="absolute top-4 bottom-4 left-0 w-1 rounded-r-full bg-[var(--color-gold-500)]/60 opacity-0 transition-opacity group-has-aria-checked-true/consent:opacity-100"
                />
                <FormControl
                  as={Checkbox}
                  checked={field.value === true}
                  onCheckedChange={(v: boolean | "indeterminate") =>
                    field.onChange(v === true)
                  }
                  className="mt-0.5 size-5 shrink-0"
                />
                <div className="grid gap-1">
                  <FormLabel className="text-foreground/85 text-xs leading-relaxed font-normal">
                    {TCPA_CONSENT_TEXT}
                  </FormLabel>
                  <FormMessage />
                </div>
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="turnstileToken"
            render={({ field }) => (
              <FormItem>
                <Turnstile
                  // Read process.env directly (NOT via the @/lib/env object):
                  // Next.js only inlines NEXT_PUBLIC_* into the CLIENT bundle
                  // for literal `process.env.NEXT_PUBLIC_X` references. Going
                  // through the aggregated env object (safeParse(process.env))
                  // left this empty in the browser, so the widget always fell
                  // back to "unavailable" even with the key set in Vercel.
                  siteKey={process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? ""}
                  onToken={handleTurnstileToken}
                  action="lead-form"
                />
                <input type="hidden" {...field} value={field.value ?? ""} />
                <FormMessage />
              </FormItem>
            )}
          />

          <Button
            type="submit"
            size="marketing"
            disabled={!hydrated || form.formState.isSubmitting}
            className="group/cta from-primary via-primary to-primary relative h-auto min-h-12 w-full justify-center gap-2 overflow-hidden bg-gradient-to-r py-3.5 text-base whitespace-normal shadow-[0_10px_30px_-10px_rgba(18,23,27,0.5)] transition-all hover:translate-y-[-1px] hover:shadow-[0_18px_40px_-12px_rgba(18,23,27,0.6)]"
          >
            <span className="relative z-10 flex items-center gap-2 text-base font-medium">
              {form.formState.isSubmitting ? (
                <>
                  <span className="border-primary-foreground/30 border-t-primary-foreground inline-block h-4 w-4 animate-spin rounded-full border-2" />
                  Sending…
                </>
              ) : (
                <>Request Free Consultation</>
              )}
            </span>
            <ArrowRight
              className="relative z-10 h-5 w-5 flex-none transition-transform group-hover/cta:translate-x-1"
              aria-hidden
            />
            <span
              aria-hidden
              className="absolute inset-y-0 left-[-30%] w-1/3 -skew-x-12 bg-white/15 opacity-0 transition-all duration-700 group-hover/cta:left-[120%] group-hover/cta:opacity-100"
            />
          </Button>

          {/* Trust strip below the CTA — three short, scannable proofs */}
          <div className="border-border/60 text-muted-foreground grid grid-cols-1 gap-2 border-t pt-5 text-xs leading-snug @md:grid-cols-3 @md:gap-3">
            <div className="flex flex-row items-center gap-2 text-left @md:flex-col @md:gap-1 @md:text-center">
              <ShieldCheck
                className="text-primary h-4 w-4 flex-none"
                aria-hidden
              />
              <span>No recovery, no attorney fees or case expenses.</span>
            </div>
            <div className="flex flex-row items-center gap-2 text-left @md:flex-col @md:gap-1 @md:text-center">
              <CheckCircle2
                className="text-primary h-4 w-4 flex-none"
                aria-hidden
              />
              <span>Reply in 1 business hr</span>
            </div>
            <div className="flex flex-row items-center gap-2 text-left @md:flex-col @md:gap-1 @md:text-center">
              <Phone className="text-primary h-4 w-4 flex-none" aria-hidden />
              <span>Confidential intake</span>
            </div>
          </div>

          <p className="text-muted-foreground text-xs">
            By submitting, you confirm you have read and agreed to our{" "}
            <Link
              href="/legal/privacy"
              className="hover:text-primary underline underline-offset-2"
            >
              Privacy Policy
            </Link>
            . Submitting this form does not create an attorney-client
            relationship.
          </p>
        </form>
      </Form>
    </div>
  );
}

function safeJson(
  res: Response,
): Promise<{ error?: string; issues?: unknown }> {
  return res.json().catch(() => ({}));
}

/** Fire a PostHog event if the SDK is loaded. Never sends PII. */
function captureEvent(event: string, props?: Record<string, unknown>) {
  track(event, props); // queued until PostHog loads (see lib/analytics/track)
}
