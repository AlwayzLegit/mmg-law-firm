/**
 * MMG Law design tokens, direction A (Chambers). OPS-640, spec on OPS-639.
 *
 * This file is the one source of the brand kit's values. `src/components/v3/tokens.css`
 * repeats them as `--mmg-*` custom properties under `.theme-v3`, and
 * `contrast.test.ts` fails when the two differ or when a listed pairing drops
 * below WCAG 2.2 AA. Nothing in the app reads these values yet: moving pages
 * onto them is OPS-643, on staging, with the owner's yes before each merge.
 *
 * Words on any page come from `src/lib/constants.ts`, never from here.
 */

export const colors = {
  /** The one dark: header, footer, dark bands. */
  ink: "#12171b",
  /** Body text on light. */
  text: "#2b343b",
  /** Secondary text on light. */
  muted: "#4a5157",
  /** Page ground. */
  ivory: "#f8f4ed",
  /** Cards and form panels. */
  card: "#fffdf8",
  /** Alternate band. */
  sand: "#f1e6cf",
  /** Decorative rules only, never the edge of a control. */
  line: "#e3d6bb",
  /** Edges of inputs, selects and checkboxes. */
  fieldBorder: "#8c7a55",
  /** Text accents and primary buttons on light. */
  bronze: "#8a5a1c",
  /** Hover of the primary button on light. */
  bronzeHover: "#6f4512",
  /** On ink only: primary button on dark, ghost outline, links on dark. */
  gold: "#e8c384",
  /** Text on dark. */
  ivoryOnInk: "#f8f4ed",
  /** Secondary text on dark. */
  mutedOnInk: "#b9c0c4",
  /** Field errors. */
  error: "#a12a1d",
} as const;

export type ColorName = keyof typeof colors;

/** Shades the kit retires. They must fail the contrast test where they are listed. */
export const retiredTextShades = ["#9a7330", "#a8813f", "#c9a35a"] as const;
export const retiredControlEdges = ["#e0d2b4", "#e3d6bb"] as const;

/** Font sizes in px. Body is 17 with line height 1.6. */
export const fontSizes = [13, 14, 16, 17, 19, 25, 32, 48] as const;
export const bodyLineHeight = 1.6;

/** One spacing scale, in px, steps of 4 and up. */
export const spacing = [4, 8, 12, 16, 24, 32, 48, 64, 96] as const;

export const radius = "2px";
export const fieldBorderWidth = "1.5px";
export const focusRingWidth = "3px";

/** Minimum heights in px. */
export const controlHeights = {
  button: 48,
  buttonSmall: 44,
  field: 48,
} as const;

/**
 * Font stacks. The variables are the ones the root document already defines
 * (`--font-libre`, `--font-lato`, `--font-noto-armenian`); no font file is added.
 */
export const fonts = {
  heading: 'var(--font-libre), Georgia, "Times New Roman", serif',
  body: 'Georgia, "Times New Roman", serif',
  label: 'var(--font-lato), "Helvetica Neue", Arial, sans-serif',
  headingArmenian:
    'var(--font-noto-armenian), Georgia, "Times New Roman", serif',
  headingRussian: 'Georgia, "Times New Roman", serif',
} as const;

/** Labels, buttons and eyebrows: Lato 700, uppercase, 13px, this tracking. Armenian eyebrows are not tracked. */
export const labelLetterSpacing = "0.14em";

export type PairingKind = "text" | "large text" | "control edge";

export type Pairing = {
  /** Colour name from `colors`. */
  fg: ColorName;
  /** Colour name from `colors`. */
  bg: ColorName;
  kind: PairingKind;
  /** The ratio written in the OPS-639 spec, to two decimals. */
  spec?: number;
  use: string;
};

/** Smallest ratio WCAG 2.2 AA accepts for each kind (1.4.3 and 1.4.11). */
export const minRatio: Record<PairingKind, number> = {
  text: 4.5,
  "large text": 3,
  "control edge": 3,
};

/** Every pairing the kit lists. The contrast test computes each one. */
export const pairings: readonly Pairing[] = [
  {
    fg: "text",
    bg: "ivory",
    kind: "text",
    spec: 11.56,
    use: "Body text on the page ground",
  },
  {
    fg: "text",
    bg: "card",
    kind: "text",
    spec: 12.47,
    use: "Body text on a card",
  },
  {
    fg: "text",
    bg: "sand",
    kind: "text",
    spec: 10.23,
    use: "Body text on the alternate band",
  },
  {
    fg: "muted",
    bg: "ivory",
    kind: "text",
    spec: 7.35,
    use: "Secondary text on the page ground",
  },
  {
    fg: "muted",
    bg: "card",
    kind: "text",
    spec: 7.93,
    use: "Secondary text on a card",
  },
  {
    fg: "bronze",
    bg: "ivory",
    kind: "text",
    spec: 5.38,
    use: "Accent text on the page ground",
  },
  {
    fg: "bronze",
    bg: "card",
    kind: "text",
    spec: 5.8,
    use: "Accent text on a card",
  },
  {
    fg: "bronze",
    bg: "sand",
    kind: "text",
    spec: 4.76,
    use: "Accent text on the alternate band",
  },
  {
    fg: "card",
    bg: "bronze",
    kind: "text",
    spec: 5.8,
    use: "Label of the primary button on light",
  },
  {
    fg: "card",
    bg: "bronzeHover",
    kind: "text",
    spec: 8.15,
    use: "Label of the primary button on hover",
  },
  {
    fg: "gold",
    bg: "ink",
    kind: "text",
    spec: 10.8,
    use: "Links and ghost button on dark",
  },
  {
    fg: "ink",
    bg: "gold",
    kind: "text",
    spec: 10.8,
    use: "Label of the primary button on dark",
  },
  {
    fg: "ivoryOnInk",
    bg: "ink",
    kind: "text",
    spec: 16.45,
    use: "Text on dark",
  },
  {
    fg: "mutedOnInk",
    bg: "ink",
    kind: "text",
    spec: 9.79,
    use: "Secondary text on dark",
  },
  {
    fg: "error",
    bg: "card",
    kind: "text",
    spec: 7.21,
    use: "Field error text",
  },
  {
    fg: "fieldBorder",
    bg: "card",
    kind: "control edge",
    spec: 4.11,
    use: "Input edge on a card",
  },
  {
    fg: "fieldBorder",
    bg: "ivory",
    kind: "control edge",
    spec: 3.81,
    use: "Input edge on the page ground",
  },
  {
    fg: "bronze",
    bg: "ivory",
    kind: "control edge",
    spec: 5.38,
    use: "Focus ring on light",
  },
  {
    fg: "gold",
    bg: "ink",
    kind: "control edge",
    spec: 10.8,
    use: "Focus ring on dark",
  },
];

/** CSS custom property name for a colour: `bronzeHover` becomes `--mmg-bronze-hover`. */
export function cssName(key: string): string {
  return "--mmg-" + key.replace(/([A-Z])/g, "-$1").toLowerCase();
}

/** Every `--mmg-*` property that `tokens.css` must hold, with its value. */
export function cssVariables(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(colors)) out[cssName(k)] = v;
  fontSizes.forEach((px) => (out[`--mmg-text-${px}`] = `${px}px`));
  out["--mmg-leading-body"] = String(bodyLineHeight);
  spacing.forEach((px) => (out[`--mmg-space-${px}`] = `${px}px`));
  out["--mmg-radius"] = radius;
  out["--mmg-field-border-width"] = fieldBorderWidth;
  out["--mmg-focus-ring-width"] = focusRingWidth;
  out["--mmg-button-height"] = `${controlHeights.button}px`;
  out["--mmg-button-height-small"] = `${controlHeights.buttonSmall}px`;
  out["--mmg-field-height"] = `${controlHeights.field}px`;
  out["--mmg-font-heading"] = fonts.heading;
  out["--mmg-font-body"] = fonts.body;
  out["--mmg-font-label"] = fonts.label;
  out["--mmg-font-heading-armenian"] = fonts.headingArmenian;
  out["--mmg-font-heading-russian"] = fonts.headingRussian;
  out["--mmg-label-tracking"] = labelLetterSpacing;
  return out;
}
