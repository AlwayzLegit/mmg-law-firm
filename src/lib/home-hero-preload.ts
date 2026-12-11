/**
 * The Link header the proxy sends with the home document, so the browser
 * starts the hero (the page's LCP image) before it has parsed the HTML.
 *
 * The URLs are written out here, not built with next/image, so the proxy
 * bundle does not pull the image helpers in. home-hero.test.ts holds them
 * equal to HOME_HERO (src/components/v3/accident-hero.ts), which the page's
 * CSS background uses: the preload and the CSS must name the same files, or
 * the browser fetches the image twice.
 */
const IMAGE =
  "/_next/image?url=%2Fv3%2Fbackgrounds%2Fhomepage-law-library-background.webp";

export const HOME_HERO_DESKTOP_MEDIA = "(min-width: 768px)";
export const HOME_HERO_MOBILE_MEDIA = "(max-width: 767px)";
export const HOME_HERO_DESKTOP_SRC = `${IMAGE}&w=3840&q=65`;
export const HOME_HERO_DESKTOP_SRCSET = `${IMAGE}&w=1920&q=65 1x, ${IMAGE}&w=3840&q=65 2x`;
export const HOME_HERO_MOBILE_SRC = `${IMAGE}&w=1200&q=65`;

export const HOME_HERO_PRELOAD = [
  `<${HOME_HERO_DESKTOP_SRC}>; rel=preload; as=image; imagesrcset="${HOME_HERO_DESKTOP_SRCSET}"; media="${HOME_HERO_DESKTOP_MEDIA}"; fetchpriority=high`,
  `<${HOME_HERO_MOBILE_SRC}>; rel=preload; as=image; media="${HOME_HERO_MOBILE_MEDIA}"; fetchpriority=high`,
].join(", ");
