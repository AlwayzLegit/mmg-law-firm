# MMG Law brand kit, direction A (Chambers)

OPS-640 (build), OPS-639 (the plan, the audit and the owner's pick). The owner chose direction A on 2026-12-13: the charcoal, gold and ivory look the v3 pages already have, made consistent and readable.

This file says what the kit is. The values live in one place, `src/lib/design/tokens.ts`. `src/components/v3/tokens.css` repeats them as `--mmg-*` custom properties under `.theme-v3`, and `src/lib/design/contrast.test.ts` fails when the two differ or when a listed pairing drops below WCAG 2.2 AA. Nothing in `src` reads a `--mmg-*` property yet, so no live page looks different. Moving pages onto the kit is OPS-643, one slice at a time on staging, with the owner's yes before each merge.

What the kit does not touch: page copy, the four disclaimers, firm contact details (always from `src/lib/constants.ts`), the lead form, and the admin, which keeps its navy palette. The v3 page bodies are generated from `tools/v3-design`; read its README before changing a generated file.

## Color

Contrast ratios are computed by the test. Text needs 4.5 to 1, large text and control edges 3 to 1.

| Token                | Value   | Use                                                                                                            |
| -------------------- | ------- | -------------------------------------------------------------------------------------------------------------- |
| `--mmg-ink`          | #12171b | The one dark: header, footer, dark bands. It replaces the charcoal header, the navy footer and the slate cards |
| `--mmg-text`         | #2b343b | Body text on light                                                                                             |
| `--mmg-muted`        | #4a5157 | Secondary text on light                                                                                        |
| `--mmg-ivory`        | #f8f4ed | Page ground                                                                                                    |
| `--mmg-card`         | #fffdf8 | Cards and form panels                                                                                          |
| `--mmg-sand`         | #f1e6cf | Alternate band                                                                                                 |
| `--mmg-line`         | #e3d6bb | Decorative rules only, never the edge of a control                                                             |
| `--mmg-field-border` | #8c7a55 | Edges of inputs, selects and checkboxes                                                                        |
| `--mmg-bronze`       | #8a5a1c | Text accents and primary buttons on light                                                                      |
| `--mmg-bronze-hover` | #6f4512 | Hover of the primary button on light                                                                           |
| `--mmg-gold`         | #e8c384 | On ink only: primary button on dark with ink text, ghost button outline, links on dark                         |
| `--mmg-ivory-on-ink` | #f8f4ed | Text on dark                                                                                                   |
| `--mmg-muted-on-ink` | #b9c0c4 | Secondary text on dark                                                                                         |
| `--mmg-error`        | #a12a1d | Field errors                                                                                                   |

Gold is never used on a light ground. Retired as text: #9a7330, #a8813f, #c9a35a. Retired as control edges: #e0d2b4, #e3d6bb. The test checks that each of them fails where it used to be used.

## Type

- Headings: Libre Baskerville, weight 400 (`--mmg-font-heading`). Body: Georgia (`--mmg-font-body`). Labels, buttons and eyebrows: Lato 700, uppercase, 13px, letter spacing 0.14em (`--mmg-font-label`, `--mmg-label-tracking`).
- Armenian (`/hy`): Noto Serif Armenian, already self hosted (`--mmg-font-heading-armenian`). Headings weight 600 to 700, line height about 1.3. Armenian eyebrows are not uppercased and not tracked.
- Russian (`/ru`): headings stay Georgia, because Libre Baskerville has no Cyrillic (`--mmg-font-heading-russian`).
- No new font file is added by the kit. The files in use today measure about 33 KB (Libre Baskerville latin), 23 KB (Lato 700 latin) and 34 KB (Noto Serif Armenian subset).
- Today's live chrome puts Georgia first in the heading stack (`v3-chrome.css`). The kit's heading stack puts Libre Baskerville first, as the spec says. Which one a page uses is decided when the page moves onto the kit (OPS-643), on staging.
- Size scale in px: 13, 14, 16, 17, 19, 25, 32, 48 (`--mmg-text-13` to `--mmg-text-48`). Body is 17 with line height 1.6 (`--mmg-leading-body`).

## Space, corners, borders

- One spacing scale in steps of 4: 4, 8, 12, 16, 24, 32, 48, 64, 96 (`--mmg-space-4` to `--mmg-space-96`).
- Corner radius 2px everywhere (`--mmg-radius`). Borders, not shadows.
- Buttons at least 48px tall, small buttons 44px. Fields 48px tall with a 1.5px field border and a visible label above (`--mmg-button-height`, `--mmg-button-height-small`, `--mmg-field-height`, `--mmg-field-border-width`).
- Focus ring 3px (`--mmg-focus-ring-width`): bronze on light, gold on dark, visible on every interactive element.

## Logo, icons, photos

- Logo: the gold wordmark on ink is the main one (`public/v3/logos/mmg-law-firm-gold-wordmark.svg`). The ink wordmark for light grounds is `public/v3/logos/mmg-law-firm-ink-wordmark.svg`, the same drawing in #12171b, with the separator line in the same ink and without the provenance block the gold file carries. Never put the gold wordmark on a light ground.
- Clear space equals the height of the M. Smallest width 120px. No shadow, no outline, no recoloring.
- Icons: thin outline, 1.35 to 1.5px stroke, bronze, no fills or tiles. `lucide-react` is already in the repo.
- Photos: warm, low light library and office scenes with the attorney. The photos in use fit. No stock handshakes or gavels.

## Components the next rows build (OPS-641)

Buttons (primary, secondary, primary on dark, ghost on dark, small, full width, text link), eyebrow with a short rule, headings, practice card with an outline icon, form field with visible label, hint and error state, consent checkbox, accordion (details and summary with plus and minus), numbered steps, breadcrumb, header, hero with photo, trust strip, call to action band, footer with the firm details, the language links spaced apart, "Attorney Advertising" and the four disclaimers, and a phone bar for small screens that never covers the form or its consent text.

## Don't

- Don't use a color, size, space or font that is not in the kit, and don't write a raw hex value in a component once its page is on the kit (the off-system check under Checks stops it).
- Don't use gold as text on a light ground, or a line color as the edge of a control.
- Don't use shadows, rounded corners above 2px, or a second dark.
- Don't use stock handshake or gavel photos.
- Don't write firm details, disclaimers or claims by hand: they come from `src/lib/constants.ts`, the four disclaimers verbatim. No invented case results, testimonials or credentials, no guarantee language.
- Don't loosen a Lighthouse gate to make a page fit.

## Checks

Two tests run in the existing "Types and tests" step on every pull request. They change no workflow and deploy nothing.

- `src/lib/design/off-system.test.ts` counts raw hex colors (`#rgb`, `#rrggbb`, `#rrggbbaa`) and font sizes outside the eight in the kit (`font-size:` in CSS, `fontSize:` in a style object, `text-[..px]` in a class) in `src/components/v3`, `src/components/intl` and `src/app/(marketing)`, file by file. Today's counts are in `tools/design-check/off-system-baseline.json`. The baseline only goes down: a pull request that raises a file's count fails and names the file, and one that lowers it fails until the baseline is lowered in the same change. A file that is not in the baseline must have none. To lower the baseline after a rollout slice, run `UPDATE_BASELINE=1 pnpm vitest run src/lib/design/off-system.test.ts` and check that every number in the diff went down. Sizes inside `clamp()` or `var()` are not read. The admin is out of scope.
- `src/lib/design/fonts-allowlist.test.ts` fixes the set of fonts: Inter, Fraunces, Lato and Libre Baskerville through `next/font/google`, and the one self-hosted file, the Armenian serif under `public/fonts`. A new family, a `next/font/local` import, another font file or a hand-written font host request fails the test. Adding a font is a decision, not a side effect of a page.

## Speed budget

The speed budget is the Lighthouse gate (`.github/workflows/lighthouse.yml`, configured in the `.lighthouserc.*.json` files). Do not change it in a design row. As written today: on every page performance 0.90, accessibility 0.95, best practices 0.95 and SEO 1.0 are warnings; on home, contact and car accidents, accessibility below 0.95 and performance below 0.80 fail the job; on home, mobile performance below 0.90 on the median of three runs fails the job (OPS-592). Raise a floor only after the pages have been faster for some time, as a separate decision.
