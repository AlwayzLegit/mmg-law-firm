import { Bike, Car, Truck } from "lucide-react";
import type { ReactNode } from "react";

import { FIRM } from "@/lib/constants";
import { getDictionary } from "@/lib/i18n";
import type { RoutedLocale } from "@/lib/i18n/config";

import { Accordion } from "./accordion";
import { Breadcrumb } from "./breadcrumb";
import { Button } from "./button";
import { CtaBand } from "./cta-band";
import { Eyebrow } from "./eyebrow";
import { Heading } from "./heading";
import { PracticeCard } from "./practice-card";
import { Steps } from "./steps";
import { TextLink } from "./text-link";
import { TrustStrip } from "./trust-strip";

/** The nine parts shown on the preview pages, in order. */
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

  return (
    <div className="ds-preview" data-ds-preview={locale}>
      <Eyebrow>{t.landing.eyebrow}</Eyebrow>
      <Heading level={1}>Design system: core components</Heading>
      <p>
        Direction A, Chambers. Staging only, not indexed. Each part is shown at
        rest, with a pointer over it, with keyboard focus and, where it applies,
        disabled.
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
    </div>
  );
}
