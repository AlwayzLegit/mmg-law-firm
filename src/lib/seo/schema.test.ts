import { describe, expect, it } from "vitest";

import {
  articleModifiedAt,
  buildArticle,
  buildBreadcrumbList,
  buildFaqPage,
} from "./schema";
import { canonicalUrl } from "./canonical";

describe("buildBreadcrumbList", () => {
  it("emits 1-based positions with canonical item URLs", () => {
    const node = buildBreadcrumbList([
      { name: "Home", path: "/" },
      { name: "Contact", path: "/contact" },
    ]);
    expect(node["@type"]).toBe("BreadcrumbList");
    const items = node.itemListElement as Array<Record<string, unknown>>;
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      position: 1,
      name: "Home",
      item: canonicalUrl("/"),
    });
    expect(items[1]).toMatchObject({
      position: 2,
      item: canonicalUrl("/contact"),
    });
  });
});

describe("buildFaqPage", () => {
  it("maps each item to a Question/Answer pair", () => {
    const node = buildFaqPage([
      { question: "Do you charge upfront?", answer: "No — contingency." },
    ]);
    expect(node["@type"]).toBe("FAQPage");
    const entities = node.mainEntity as Array<Record<string, unknown>>;
    expect(entities).toHaveLength(1);
    expect(entities[0]["@type"]).toBe("Question");
    expect(entities[0].name).toBe("Do you charge upfront?");
    expect((entities[0].acceptedAnswer as Record<string, unknown>).text).toBe(
      "No — contingency.",
    );
  });
});

describe("buildArticle", () => {
  it("falls back dateModified to datePublished when not given", () => {
    const node = buildArticle({
      title: "T",
      description: "D",
      path: "/blog/post",
      publishedAt: "2026-01-01T00:00:00Z",
    });
    expect(node.dateModified).toBe("2026-01-01T00:00:00Z");
    expect(node.mainEntityOfPage).toBe(canonicalUrl("/blog/post"));
  });

  it("wraps a provided image in an array, omits it otherwise", () => {
    const withImg = buildArticle({
      title: "T",
      description: "D",
      path: "/blog/post",
      image: "https://example.com/a.png",
    });
    expect(withImg.image).toEqual(["https://example.com/a.png"]);

    const without = buildArticle({ title: "T", description: "D", path: "/x" });
    expect(without.image).toBeUndefined();
  });
});

describe("articleModifiedAt", () => {
  const published = "2026-01-01T00:00:00Z";

  it("uses the update time when it is later than publication", () => {
    expect(articleModifiedAt(published, "2026-02-01T10:00:00Z")).toBe(
      "2026-02-01T10:00:00Z",
    );
  });

  it("falls back to publication when the update is earlier or equal", () => {
    expect(articleModifiedAt(published, "2025-12-31T00:00:00Z")).toBe(published);
    expect(articleModifiedAt(published, published)).toBe(published);
  });

  it("falls back to publication when the update is missing or unparsable", () => {
    expect(articleModifiedAt(published, null)).toBe(published);
    expect(articleModifiedAt(published, undefined)).toBe(published);
    expect(articleModifiedAt(published, "not a date")).toBe(published);
  });

  it("returns undefined without a publication date", () => {
    expect(articleModifiedAt(undefined, "2026-02-01T10:00:00Z")).toBeUndefined();
  });
});

describe("buildArticle modifiedAt", () => {
  it("writes the given modifiedAt as dateModified", () => {
    const node = buildArticle({
      title: "T",
      description: "D",
      path: "/blog/post",
      publishedAt: "2026-01-01T00:00:00Z",
      modifiedAt: "2026-02-01T10:00:00Z",
    });
    expect(node.datePublished).toBe("2026-01-01T00:00:00Z");
    expect(node.dateModified).toBe("2026-02-01T10:00:00Z");
  });
});
