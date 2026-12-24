import { FIRM, FIRM_FULL_ADDRESS } from "@/lib/constants";
import {
  attorneySameAs,
  firmSameAs,
  getFirmSettings,
} from "@/lib/data/firm-settings";
import { canonicalUrl, defaultOgImageUrl, siteUrl } from "@/lib/seo/canonical";

type GraphNode = Record<string, unknown>;

/** Canonical `@id` of the firm's single LegalService entity. Page-specific
 *  Service nodes reference this provider; they are not additional businesses. */
export const FIRM_LEGAL_SERVICE_ID = `${siteUrl()}#legal-service`;
const FIRM_ID = FIRM_LEGAL_SERVICE_ID;
const ATTORNEY_ID = `${siteUrl()}#attorney-mihran`;
const WEBSITE_ID = `${siteUrl()}#website`;

type ServiceOpts = {
  path: string;
  name: string;
  description?: string;
  serviceType?: string;
  areaServed: { "@type": "State" | "City" | "AdministrativeArea"; name: string };
};

/** LegalService describes the firm, while Service describes what it offers.
 *  Keep the single Glendale business/address in the sitewide graph. */
export function buildService({ path, name, description, serviceType, areaServed }: ServiceOpts): GraphNode {
  return {
    "@context": "https://schema.org",
    "@type": "Service",
    "@id": `${canonicalUrl(path)}#service`,
    name,
    url: canonicalUrl(path),
    image: defaultOgImageUrl(),
    ...(description ? { description } : {}),
    ...(serviceType ? { serviceType } : {}),
    areaServed,
    provider: { "@id": FIRM_LEGAL_SERVICE_ID },
  };
}

function legalServiceNode(sameAs: string[]): GraphNode {
  return {
    // `Attorney` is the most specific schema.org subtype of LegalService —
    // pairing both gives search engines an explicit legal-vertical signal
    // while preserving the LegalService @id other nodes reference.
    "@type": ["LegalService", "Attorney"],
    "@id": FIRM_ID,
    name: FIRM.legalName,
    url: siteUrl(),
    telephone: FIRM.phone,
    image: defaultOgImageUrl(),
    priceRange: "Free Consultation",
    address: {
      "@type": "PostalAddress",
      streetAddress: FIRM.address.street,
      addressLocality: FIRM.address.city,
      addressRegion: FIRM.address.state,
      postalCode: FIRM.address.zip,
      addressCountry: FIRM.address.country,
    },
    geo: {
      "@type": "GeoCoordinates",
      latitude: FIRM.geo.lat,
      longitude: FIRM.geo.lng,
    },
    areaServed: {
      "@type": "State",
      name: "California",
    },
    sameAs,
  };
}

function attorneyNode(sameAs: string[]): GraphNode {
  return {
    "@type": "Person",
    "@id": ATTORNEY_ID,
    name: FIRM.attorneyName,
    jobTitle: "Attorney",
    worksFor: { "@id": FIRM_ID },
    memberOf: {
      "@type": "Organization",
      name: "State Bar of California",
    },
    identifier: FIRM.barNumber,
    url: canonicalUrl("/attorneys/mihran-ghazaryan"),
    ...(sameAs.length > 0 ? { sameAs } : {}),
  };
}

function websiteNode(): GraphNode {
  return {
    "@type": "WebSite",
    "@id": WEBSITE_ID,
    url: siteUrl(),
    name: FIRM.legalName,
    publisher: { "@id": FIRM_ID },
  };
}

export async function buildOrganizationGraph(): Promise<GraphNode> {
  const settings = await getFirmSettings();
  return {
    "@context": "https://schema.org",
    "@graph": [
      legalServiceNode(firmSameAs(settings)),
      attorneyNode(attorneySameAs()),
      websiteNode(),
    ],
  };
}

export type Crumb = { name: string; path: string };

export function buildBreadcrumbList(crumbs: Crumb[]): GraphNode {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: crumbs.map((c, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: c.name,
      item: canonicalUrl(c.path),
    })),
  };
}

type FaqItem = { question: string; answer: string };

export function buildFaqPage(items: FaqItem[]): GraphNode {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: items.map((it) => ({
      "@type": "Question",
      name: it.question,
      acceptedAnswer: {
        "@type": "Answer",
        text: it.answer,
      },
    })),
  };
}

// MMG-L5: buildReviewsSchema was removed. It was never called, gave a review
// without a rating 5 stars and put AggregateRating on the firm's own node, which
// would publish invented ratings (hard rule 6) and self-serving review markup.
// Do not add review or rating markup without a real, sourced rating per review.

type ArticleOpts = {
  title: string;
  description: string;
  path: string;
  image?: string;
  publishedAt?: string;
  modifiedAt?: string;
  author?: string;
};

/**
 * The date an Article last changed, for dateModified: the post's own updated
 * time when it is a valid date later than publication, otherwise the
 * publication date (never earlier than datePublished). OPS-795.
 */
export function articleModifiedAt(
  publishedAt?: string,
  updatedAt?: string | null,
): string | undefined {
  if (!publishedAt) return undefined;
  if (!updatedAt) return publishedAt;
  const published = Date.parse(publishedAt);
  const updated = Date.parse(updatedAt);
  if (Number.isNaN(published) || Number.isNaN(updated)) return publishedAt;
  return updated > published ? updatedAt : publishedAt;
}

export function buildArticle({
  title,
  description,
  path,
  image,
  publishedAt,
  modifiedAt,
  author = FIRM.attorneyName,
}: ArticleOpts): GraphNode {
  return {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: title,
    description,
    mainEntityOfPage: canonicalUrl(path),
    image: image ? [image] : undefined,
    author: {
      "@type": "Person",
      name: author,
    },
    publisher: { "@id": FIRM_ID },
    datePublished: publishedAt,
    dateModified: modifiedAt ?? publishedAt,
  };
}

export const FIRM_DISPLAY_ADDRESS = FIRM_FULL_ADDRESS;
