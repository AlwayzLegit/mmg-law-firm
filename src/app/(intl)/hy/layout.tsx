import type { ReactNode } from "react";
import { preload } from "react-dom";

import { IntlRoot } from "@/components/intl/intl-root";

export { viewport } from "@/components/layout/root-document";

// Georgia (the v3 serif) has no Armenian glyphs; Noto Serif Armenian fills
// them per glyph so Latin digits and the firm name keep the house face (the
// @font-face and the --font-noto-armenian variable are in intl.css, under
// .lang-hy). It is preloaded here, and only on /hy: discovered late, it
// swapped in after first paint and shifted the hero (CLS 0.23). /ru and /es
// never load it; their one Armenian word (the language switcher) uses the
// system font, as on the English site.
// Hand preload, not next/font: next/font merges the font CSS of every root
// layout into one chunk and its preload then landed on every route, 35 KB
// before first paint on the home page (OPS-590, read on a local build). The
// file is the same Noto Serif Armenian 2.008 variable font, armenian subset.
const ARMENIAN_FONT_URL =
  "/fonts/noto-serif-armenian-armenian-wght-normal.woff2";

export default function Layout({ children }: { children: ReactNode }) {
  preload(ARMENIAN_FONT_URL, {
    as: "font",
    type: "font/woff2",
    crossOrigin: "anonymous",
  });
  return <IntlRoot locale="hy">{children}</IntlRoot>;
}
