import { Bike, Car, Truck } from "lucide-react";
import type { ReactNode } from "react";

import { copyrightLine } from "@/components/intl/footer-line";
import { V3Img } from "@/components/v3/v3-img";
import { FIRM } from "@/lib/constants";
import { fmt, getDictionary } from "@/lib/i18n";
import {
  DEFAULT_LOCALE,
  LOCALE_NAMES,
  ROUTED_LOCALES,
  localePath,
  type Locale,
  type RoutedLocale,
} from "@/lib/i18n/config";

import { Accordion } from "./accordion";
import { Breadcrumb } from "./breadcrumb";
import { Button } from "./button";
import { CtaBand } from "./cta-band";
import { Eyebrow } from "./eyebrow";
import {
  ConsentCheckbox,
  SelectField,
  TextField,
  TextareaField,
} from "./field";
import { SiteFooter } from "./footer";
import { SiteHeader } from "./header";
import { Heading } from "./heading";
import { Hero } from "./hero";
import { PhoneBar } from "./phone-bar";
import { PracticeCard } from "./practice-card";
import { Steps } from "./steps";
import { TextLink } from "./text-link";
import { TrustStrip } from "./trust-strip";

/**
 * The parts shown on the preview pages, in order: the nine of OPS-641, then
 * the form controls, header, hero, footer and call bar of OPS-657.
 */
export const DS_PARTS = [
  "button",
  "eyebrow",
  "heading",
  "practice-card",
  "accordion",
  "steps",
  "breadcrumb",
  "trust-strip",
  "cta-band",
  "form-field",
  "select",
  "textarea",
  "consent-checkbox",
  "header",
  "hero",
  "footer",
  "phone-bar",
] as const;

function Part({
  name,
  children,
}: {
  name: (typeof DS_PARTS)[number];
  children: ReactNode;
}) {
  return (
    <section
      className="ds-preview-part"
      data-part={name}
      aria-labelledby={`ds-${name}`}
    >
      <h2 id={`ds-${name}`} className="ds-preview-name">
        {name}
      </h2>
      {children}
    </section>
  );
}

function State({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="ds-preview-state">
      {children}
      <span>{label}</span>
    </div>
  );
}

/**
 * Every part in every state. Sample words come from the existing localized
 * dictionary (the same strings the live /hy and /ru pages use) or are plain
 * labels ("Primary button"); nothing here is a case result, a testimonial, a
 * credential or a promise. Hover and focus are forced with a class so they
 * can be seen without a pointer or a keyboard.
 */
export function DesignSystemPreview({
  locale,
}: {
  locale: "en" | RoutedLocale;
}) {
  const t = getDictionary(locale);
  const practices = [
    {
      key: "car",
      icon: <Car strokeWidth={1.25} />,
      ...t.landing.practices.car,
    },
    {
      key: "truck",
      icon: <Truck strokeWidth={1.25} />,
      ...t.landing.practices.truck,
    },
    {
      key: "moto",
      icon: <Bike strokeWidth={1.25} />,
      ...t.landing.practices.moto,
    },
  ];
  const why = [
    t.landing.why.direct,
    t.landing.why.language,
    t.landing.why.insurer,
  ];
  const accidentOptions = (
    <>
      <option value="">{t.leadForm.accidentType}</option>
      <option value="car">{t.leadForm.accidentTypes.car}</option>
      <option value="truck">{t.leadForm.accidentTypes.truck}</option>
      <option value="motorcycle">{t.leadForm.accidentTypes.motorcycle}</option>
      <option value="other">{t.leadForm.accidentTypes.other}</option>
    </>
  );
  const languages: Locale[] = [DEFAULT_LOCALE, ...ROUTED_LOCALES];
  const wordmark = (
    <V3Img
      src="uploads/logos/mmg-law-firm-gold-wordmark-with-vertical-separator-2.png"
      alt={FIRM.legalName}
      sizes="280px"
    />
  );

  return (
    <div className="ds-preview" data-ds-preview={locale}>
      <Eyebrow>{t.landing.eyebrow}</Eyebrow>
      <Heading level={1}>Design system: core components</Heading>
      <p>
        Direction A, Chambers. Staging only, not indexed. Each part is shown at
        rest, with a pointer over it, with keyboard focus and, where it applies,
        disabled or with an error. The fields here send nothing: they sit in no
        form.
      </p>

      <Part name="button">
        <div className="ds-preview-row">
          <State label="primary, rest">
            <Button>Primary button</Button>
          </State>
          <State label="primary, hover">
            <Button forceState="hover">Primary button</Button>
          </State>
          <State label="primary, focus">
            <Button forceState="focus">Primary button</Button>
          </State>
          <State label="primary, disabled">
            <Button disabled>Primary button</Button>
          </State>
          <State label="secondary, rest">
            <Button variant="secondary">Secondary button</Button>
          </State>
          <State label="secondary, hover">
            <Button variant="secondary" forceState="hover">
              Secondary button
            </Button>
          </State>
          <State label="secondary, focus">
            <Button variant="secondary" forceState="focus">
              Secondary button
            </Button>
          </State>
          <State label="small, 44px">
            <Button small>Small button</Button>
          </State>
        </div>
        <div className="ds-preview-dark">
          <State label="on dark, rest">
            <Button variant="on-dark">{t.cta.freeConsultation}</Button>
          </State>
          <State label="on dark, hover">
            <Button variant="on-dark" forceState="hover">
              {t.cta.freeConsultation}
            </Button>
          </State>
          <State label="on dark, focus">
            <Button variant="on-dark" forceState="focus">
              {t.cta.freeConsultation}
            </Button>
          </State>
          <State label="ghost on dark, rest">
            <Button variant="ghost-on-dark">{t.cta.callNow}</Button>
          </State>
          <State label="ghost on dark, hover">
            <Button variant="ghost-on-dark" forceState="hover">
              {t.cta.callNow}
            </Button>
          </State>
          <State label="ghost on dark, focus">
            <Button variant="ghost-on-dark" forceState="focus">
              {t.cta.callNow}
            </Button>
          </State>
        </div>
        <Button fullWidth>Full width button</Button>
        <div className="ds-preview-row">
          <State label="text link, rest">
            <TextLink href="#ds-button">{t.landing.attorneyLink}</TextLink>
          </State>
          <State label="text link, hover">
            <TextLink href="#ds-button" forceState="hover">
              {t.landing.attorneyLink}
            </TextLink>
          </State>
          <State label="text link, focus">
            <TextLink href="#ds-button" forceState="focus">
              {t.landing.attorneyLink}
            </TextLink>
          </State>
        </div>
      </Part>

      <Part name="eyebrow">
        <Eyebrow>{t.landing.eyebrow}</Eyebrow>
        <div className="ds-preview-dark">
          <Eyebrow onDark>{t.landing.eyebrow}</Eyebrow>
        </div>
      </Part>

      <Part name="heading">
        <Heading level={1}>{t.landing.practicesTitle}</Heading>
        <Heading level={2}>{t.landing.whyTitle}</Heading>
        <Heading level={3}>{t.landing.attorneyTitle}</Heading>
        <Heading level={2} look={3}>
          Level 2, size of a level 3
        </Heading>
      </Part>

      <Part name="practice-card">
        <div className="ds-preview-grid">
          {practices.map((p) => (
            <PracticeCard key={p.key} icon={p.icon} title={p.title}>
              {p.body}
            </PracticeCard>
          ))}
        </div>
      </Part>

      <Part name="accordion">
        <Accordion
          items={[
            {
              summary: t.landing.why.direct.title,
              body: t.landing.why.direct.body,
              open: true,
            },
            {
              summary: t.landing.why.language.title,
              body: t.landing.why.language.body,
            },
            {
              summary: t.landing.why.insurer.title,
              body: t.landing.why.insurer.body,
            },
          ]}
        />
      </Part>

      <Part name="steps">
        <Steps
          steps={[
            { title: t.contact.whatToExpect.call },
            { title: t.contact.whatToExpect.free },
            { title: t.contact.whatToExpect.privacy },
          ]}
        />
      </Part>

      <Part name="breadcrumb">
        <Breadcrumb
          label="Breadcrumb"
          items={[
            { label: t.nav.home, href: "/" },
            { label: t.nav.practiceAreas, href: "/practice-areas" },
            { label: t.landing.practices.car.title },
          ]}
        />
      </Part>

      <Part name="trust-strip">
        <TrustStrip
          label={t.landing.whyTitle}
          items={why.map((w) => w.title)}
        />
      </Part>

      <Part name="cta-band">
        <CtaBand
          heading={t.landing.contactTitle}
          body={t.landing.contactBody}
          primaryLabel={t.cta.requestConsultation}
          primaryHref="/contact"
          phone={FIRM.phone}
          phoneTel={FIRM.phoneTel}
          callLabel={t.cta.callNow}
        />
      </Part>

      <Part name="form-field">
        <div className="ds-preview-stack">
          <TextField
            id="ds-f-rest"
            label={t.leadForm.fullName}
            autoComplete="off"
          />
          <TextField
            id="ds-f-hint"
            type="tel"
            label={t.leadForm.phone}
            hint={`${t.contact.hoursLabel}: ${t.contact.hours}`}
            autoComplete="off"
          />
          <TextField
            id="ds-f-hover"
            label="Field, pointer over it"
            forceState="hover"
            autoComplete="off"
          />
          <TextField
            id="ds-f-focus"
            label="Field, keyboard focus"
            forceState="focus"
            autoComplete="off"
          />
          <TextField
            id="ds-f-error"
            label={t.leadForm.fullName}
            error={t.leadForm.fieldErrors.full_name}
            autoComplete="off"
          />
          <TextField id="ds-f-disabled" label="Field, disabled" disabled />
        </div>
      </Part>

      <Part name="select">
        <div className="ds-preview-stack">
          <SelectField id="ds-s-rest" label={t.leadForm.accidentType}>
            {accidentOptions}
          </SelectField>
          <SelectField
            id="ds-s-focus"
            label="Select, keyboard focus"
            forceState="focus"
          >
            {accidentOptions}
          </SelectField>
          <SelectField id="ds-s-disabled" label="Select, disabled" disabled>
            {accidentOptions}
          </SelectField>
        </div>
      </Part>

      <Part name="textarea">
        <div className="ds-preview-stack">
          <TextareaField id="ds-t-rest" label={t.leadForm.whatHappened} />
          <TextareaField
            id="ds-t-error"
            label={t.leadForm.whatHappened}
            error={t.leadForm.fieldErrors.description}
          />
        </div>
      </Part>

      <Part name="consent-checkbox">
        <div className="ds-preview-stack">
          <ConsentCheckbox id="ds-c-rest">{t.leadForm.consent}</ConsentCheckbox>
          <ConsentCheckbox id="ds-c-focus" forceState="focus">
            {t.leadForm.consent}
          </ConsentCheckbox>
          <ConsentCheckbox
            id="ds-c-error"
            error={t.leadForm.fieldErrors.consent_contact}
          >
            {t.leadForm.consent}
          </ConsentCheckbox>
        </div>
      </Part>

      <Part name="header">
        <SiteHeader
          homeHref="#ds-header"
          logo={wordmark}
          navLabel={t.footer.linksTitle}
          menuLabel={t.nav.menu}
          links={[
            { label: t.nav.home, href: "#ds-header", current: true },
            { label: t.nav.practiceAreas, href: "#ds-header" },
            { label: t.nav.about, href: "#ds-header" },
            { label: t.nav.contact, href: "#ds-header" },
          ]}
          phone={FIRM.phone}
          phoneTel={FIRM.phoneTel}
          cta={{ label: t.cta.freeConsultation, href: "#ds-header" }}
        />
      </Part>

      <Part name="hero">
        <div className="ds-preview-wide">
          <Hero
            headingLevel={2}
            eyebrow={t.landing.eyebrow}
            title={t.landing.h1}
            lead={t.landing.lead}
            actions={
              <>
                <Button href="#ds-hero" variant="on-dark">
                  {t.cta.requestConsultation}
                </Button>
                <Button href={`tel:${FIRM.phoneTel}`} variant="ghost-on-dark">
                  {fmt(t.cta.call, { phone: FIRM.phone })}
                </Button>
              </>
            }
            note={
              <>
                <strong>{t.cta.noFeeUnlessWeWin}</strong> {t.landing.feeNote}
              </>
            }
            photo={
              <V3Img
                src="uploads/portraits/attorney-standing-transparent-portrait.png"
                alt={FIRM.attorneyName}
                sizes="(max-width: 900px) 320px, 460px"
              />
            }
          />
          <Hero
            tone="ivory"
            headingLevel={2}
            eyebrow={t.landing.practicesTitle}
            title={t.landing.practices.car.title}
            lead={t.landing.practices.car.body}
            actions={
              <>
                <Button href="#ds-hero">{t.cta.requestConsultation}</Button>
                <Button href={`tel:${FIRM.phoneTel}`} variant="secondary">
                  {fmt(t.cta.call, { phone: FIRM.phone })}
                </Button>
              </>
            }
          />
        </div>
      </Part>

      <Part name="footer">
        <SiteFooter
          logo={
            <V3Img
              src="uploads/logos/mmg-law-firm-gold-wordmark.svg"
              alt={FIRM.legalName}
            />
          }
          hoursLabel={t.footer.hoursLabel}
          hours={t.contact.hours}
          languagesLabel={t.footer.languagesLabel}
          languages={languages.map((l) => ({
            label: LOCALE_NAMES[l].native,
            href: localePath(l, "/"),
            code: l,
            current: l === locale,
          }))}
          cta={{ label: t.footer.cta, href: localePath(locale, "/contact") }}
          columns={[
            {
              title: t.footer.linksTitle,
              links: [
                { label: t.nav.home, href: localePath(locale, "/") },
                { label: t.nav.contact, href: localePath(locale, "/contact") },
              ],
            },
            {
              title: t.footer.legalTitle,
              links: [
                {
                  label: t.footer.privacy,
                  href: "/legal/privacy",
                  hrefLang: "en",
                },
                {
                  label: t.footer.disclosures,
                  href: "/legal/disclaimer",
                  hrefLang: "en",
                },
                {
                  label: t.footer.accessibility,
                  href: "/legal/accessibility",
                  hrefLang: "en",
                },
              ],
            },
          ]}
          attorneyAdvertisingLabel={
            locale === "en" ? undefined : t.footer.attorneyAdvertising
          }
          noticesIntro={locale === "en" ? undefined : t.footer.noticesIntro}
          bottomLine={copyrightLine(
            t,
            new Date().getFullYear(),
            FIRM.founded,
            FIRM.legalName,
          )}
        />
      </Part>

      <Part name="phone-bar">
        <div className="ds-preview-row">
          <State label="every page but the contact page">
            <PhoneBar
              inline
              label={`${t.common.quickContact}, preview 1`}
              phoneTel={FIRM.phoneTel}
              callLabel={t.cta.callNow}
              consultHref={localePath(locale, "/contact")}
              consultLabel={t.cta.freeConsultation}
            />
          </State>
          <State label="the contact page: call only, the form is on the page">
            <PhoneBar
              inline
              label={`${t.common.quickContact}, preview 2`}
              phoneTel={FIRM.phoneTel}
              callLabel={fmt(t.cta.call, { phone: FIRM.phone })}
            />
          </State>
        </div>
      </Part>
    </div>
  );
}
