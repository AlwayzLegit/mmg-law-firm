import { getImageProps } from "next/image";

import { mobileHeroUrl } from "./mobile-hero";

// Preserve each original asset, intrinsic dimensions, crop and background.
// Matching density candidates let the preload and CSS request the same image.
function optimizedBackground(src: string, width: number, height: number) {
  const { props } = getImageProps({ src, alt: "", width, height, quality: 65 });
  const mobileSrc = mobileHeroUrl(src, width, height);
  return {
    src: props.src,
    srcSet: props.srcSet,
    mobileSrc,
    style: {
      "--hero-mobile": `url("${mobileSrc}")`,
      background: `#12171b url("${props.src}") center/cover no-repeat`,
      backgroundImage: `image-set(${props
        .srcSet!.split(", ")
        .map((candidate) => {
          const [url, density] = candidate.split(" ");
          return `url("${url}") ${density}`;
        })
        .join(", ")})`,
    },
  };
}

export const CAR_HERO = optimizedBackground(
  "/v3/photos/car-accident-hero.webp",
  1920,
  817,
);

export const TRUCK_HERO = optimizedBackground(
  "/v3/photos/truck-highway-hero.webp",
  1920,
  640,
);

export const HOME_HERO = optimizedBackground(
  "/v3/backgrounds/homepage-law-library-background.webp",
  1920,
  879,
);
