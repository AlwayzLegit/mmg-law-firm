import { describe, expect, it, vi } from "vitest";
import type { MouseEvent } from "react";

import { goToPageForm, PAGE_FORM_ID } from "./v3-mobile-dock";

function fakeEvent() {
  return { preventDefault: vi.fn() } as unknown as MouseEvent<HTMLAnchorElement> & {
    preventDefault: ReturnType<typeof vi.fn>;
  };
}

describe("phone bar Free consultation (OPS-666)", () => {
  it("goes to /contact when the page has no form", () => {
    const e = fakeEvent();
    goToPageForm(e, { getElementById: () => null } as unknown as Document);
    expect(e.preventDefault).not.toHaveBeenCalled();
  });

  it("scrolls to the page's own form and focuses its first field", () => {
    const focus = vi.fn();
    const scrollIntoView = vi.fn();
    const form = { scrollIntoView, querySelector: () => ({ focus }) };
    const getElementById = vi.fn(() => form);
    const e = fakeEvent();
    goToPageForm(e, { getElementById } as unknown as Document);
    expect(getElementById).toHaveBeenCalledWith(PAGE_FORM_ID);
    expect(e.preventDefault).toHaveBeenCalled();
    expect(scrollIntoView).toHaveBeenCalled();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });
});
