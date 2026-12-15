import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// OPS-665: the delivery truck and van page is an ad landing page, so it holds
// the consultation form above the fold and a call button beside the main
// button, like the car, truck and motorcycle pages. delivery.tsx is generated
// from tools/v3-design; a re-run overwrites it. If this test fails after a
// re-run, put the form back (see tools/v3-design/README.md).
describe("delivery truck page form (OPS-665)", () => {
  const source = readFileSync("src/components/v3/pages/delivery.tsx", "utf8");
  const count = (needle: string) => source.split(needle).length - 1;
  const rerun =
    "OPS-665: a re-run of tools/v3-design must keep the delivery page form";

  it("renders the lead form once, with the id the mobile dock looks for", () => {
    expect(count("<V3LeadForm "), rerun).toBe(1);
    expect(count('id="v3-form"'), rerun).toBe(1);
  });

  it("points the hero button at the form on the page", () => {
    expect(count('id={"delivery-form"}'), rerun).toBe(1);
    expect(count('href="#delivery-form"'), rerun).toBe(1);
  });

  it("offers a call button in the hero", () => {
    expect(count("{`Call `}"), rerun).toBe(1);
  });

  it("gives the form button the kit's bronze, set as values", () => {
    // Props cross from a server page to a client form, and that drops keys
    // whose value is undefined, so the colours must be real values.
    expect(count('background:"var(--mmg-bronze)",color:"var(--mmg-card)"'), rerun).toBe(1);
    expect(count('buttonClassName="ds-button--primary-inline"'), rerun).toBe(1);
    expect(count("background:undefined"), rerun).toBe(0);
  });

  it("does not preload the footer skyline as if it were the hero image", () => {
    expect(count("ImagePreload"), rerun).toBe(0);
  });
});
