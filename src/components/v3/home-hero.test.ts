import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
vi.mock("next/image", () => import("@/test/next-image-runtime-config"));
import { HOME_HERO } from "./accident-hero";
import { DESKTOP_HERO_MEDIA, MOBILE_HERO_MEDIA } from "./mobile-hero";
import {
  HOME_HERO_DESKTOP_MEDIA,
  HOME_HERO_DESKTOP_SRC,
  HOME_HERO_DESKTOP_SRCSET,
  HOME_HERO_MOBILE_MEDIA,
  HOME_HERO_MOBILE_SRC,
  HOME_HERO_PRELOAD,
} from "@/lib/home-hero-preload";

const ARTWORK = "/v3/backgrounds/homepage-law-library-background.webp";

describe("home hero delivery (OPS-590)", () => {
  it("optimizes the unchanged artwork at the allowed quality 65", () => {
    const src = new URL(HOME_HERO.src, "https://www.mmg-lawfirm.com");
    expect(src.pathname).toBe("/_next/image");
    expect(src.searchParams.get("url")).toBe(ARTWORK);
    expect(src.searchParams.get("q")).toBe("65");
    expect(HOME_HERO.style.background).toContain("#12171b");
    expect(HOME_HERO.style.background).toContain("center/cover no-repeat");
  });

  it("gives phones the 1200px candidate, set as --hero-mobile for v3.css", () => {
    const mobile = new URL(HOME_HERO.mobileSrc, "https://www.mmg-lawfirm.com");
    expect(mobile.searchParams.get("url")).toBe(ARTWORK);
    expect(mobile.searchParams.get("w")).toBe("1200");
    expect(mobile.searchParams.get("q")).toBe("65");
    expect(HOME_HERO.style["--hero-mobile"]).toBe(
      `url("${HOME_HERO.mobileSrc}")`,
    );
  });

  it("matches the image-set candidates to the srcSet", () => {
    const candidates = HOME_HERO.srcSet!.split(", ");
    expect(candidates).toHaveLength(2);
    for (const candidate of candidates) {
      const [url, density] = candidate.split(" ");
      expect(density).toMatch(/^[12]x$/);
      expect(HOME_HERO.style.backgroundImage).toContain(
        `url("${url}") ${density}`,
      );
    }
  });

  it("keeps the proxy's Link preload equal to what the CSS background requests", () => {
    expect(HOME_HERO_DESKTOP_SRC).toBe(HOME_HERO.src);
    expect(HOME_HERO_DESKTOP_SRCSET).toBe(HOME_HERO.srcSet);
    expect(HOME_HERO_MOBILE_SRC).toBe(HOME_HERO.mobileSrc);
    expect(HOME_HERO_DESKTOP_MEDIA).toBe(DESKTOP_HERO_MEDIA);
    expect(HOME_HERO_MOBILE_MEDIA).toBe(MOBILE_HERO_MEDIA);
    expect(HOME_HERO_PRELOAD.split(", <")).toHaveLength(2);
    expect(HOME_HERO_PRELOAD).toContain(
      `<${HOME_HERO.mobileSrc}>; rel=preload; as=image; media="${MOBILE_HERO_MEDIA}"`,
    );
  });

  it("serves the page from HOME_HERO.style, with no raw background file left", () => {
    const source = readFileSync("src/components/v3/pages/home.tsx", "utf8");
    expect(source).toContain("...HOME_HERO.style");
    expect(source).not.toContain(`url('${ARTWORK}')`);
    expect(source).not.toContain('"use client"');
    // The preload stays in the proxy's Link header, not in the page.
    expect(source).not.toContain("<HeroPreload");
    expect(source).not.toContain("preload(");
  });

  it("does not preload Libre Baskerville, so it cannot compete with the hero (OPS-590)", () => {
    const source = readFileSync(
      "src/components/layout/root-document.tsx",
      "utf8",
    );
    const libre = source.slice(
      source.indexOf("Libre_Baskerville({"),
      source.indexOf("const lato"),
    );
    expect(libre).toContain('display: "optional"');
    expect(libre).toContain("preload: false");
  });
});
