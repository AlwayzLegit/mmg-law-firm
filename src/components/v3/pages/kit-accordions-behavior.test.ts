// @vitest-environment jsdom
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

// OPS-705: the toggles lost their icons, so the stylesheet draws the sign from
// aria-expanded. The behaviour must stay: a click flips aria-expanded and the
// answer region, with the real car page and the real runtime.
vi.mock("next/image", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/image")>()),
  default: (props: Record<string, unknown>) => {
    const { src, alt, width, height } = props as {
      src: string | { src: string };
      alt?: string;
      width?: number;
      height?: number;
    };
    return createElement("img", {
      src: typeof src === "string" ? src : src.src,
      alt: alt ?? "",
      width,
      height,
    });
  },
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: Record<string, unknown>) =>
    createElement(
      "a",
      { href: String(href), ...pick(rest) },
      children as never,
    ),
}));
vi.mock("@/components/v3/v3-lead-form", () => ({ V3LeadForm: () => null }));
vi.mock("@/components/v3/hero-preload", () => ({ HeroPreload: () => null }));

function pick(rest: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const k of ["className", "style", "aria-label"])
    if (k in rest) out[k] = rest[k];
  return out;
}

import { V3Runtime } from "../v3-runtime";
import { V3CarPage } from "./car";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no CSS.escape; the runtime puts keys inside quoted selectors.
const cssGlobal = globalThis as unknown as {
  CSS?: { escape?: (v: string) => string };
};
cssGlobal.CSS ??= {};
cssGlobal.CSS.escape ??= (v: string) => v.replace(/["\\]/g, "\\$&");

afterEach(() => {
  document.body.innerHTML = "";
});

describe("a converted FAQ still opens and closes (OPS-705)", () => {
  it("flips aria-expanded and the answer region on a click", async () => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(V3CarPage));
    document.body.append(host);

    const toggles = [
      ...host.querySelectorAll<HTMLElement>(
        "button.ds-accordion-toggle[data-v3-aria^='carFaqs']",
      ),
    ];
    expect(toggles).toHaveLength(6);
    const first = toggles[0];
    const key = first.dataset.v3Aria!;
    expect(first.getAttribute("aria-expanded")).toBe("false");
    // no icon left in it: the sign is drawn by the stylesheet
    expect(first.querySelector("img, svg")).toBeNull();

    const answer = () =>
      host.querySelector<HTMLElement>(`div[data-v3-r="${key}"]`)!;
    expect(answer().hasAttribute("data-off")).toBe(true);

    const mount = document.createElement("div");
    document.body.append(mount);
    const root = createRoot(mount);
    await act(async () => {
      root.render(createElement(V3Runtime));
    });

    await act(async () => {
      first.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(first.getAttribute("aria-expanded")).toBe("true");
    expect(answer().hasAttribute("data-off")).toBe(false);

    await act(async () => {
      first.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(first.getAttribute("aria-expanded")).toBe("false");
    expect(answer().hasAttribute("data-off")).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });
});
