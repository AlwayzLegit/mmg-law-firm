// @vitest-environment jsdom
/**
 * After an enquiry is sent, the thank-you message takes the form's place. It must be brought into
 * view and given focus: the button sits at the foot of a long form, so without this the visitor
 * was left looking at blank space (seen on staging, Dec 31, 2026).
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/marketing/turnstile", () => ({
  Turnstile: ({ onToken }: { onToken: (t: string) => void }) => {
    queueMicrotask(() => onToken("unit-test-only"));
    return null;
  },
}));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn() }));
vi.mock("@/lib/analytics/stored-lead", () => ({ recordStoredLead: vi.fn() }));

import { V3LeadForm } from "./v3-lead-form";

const FIELDS = [
  { name: "name", placeholder: "Full name *", required: true, tag: "input" },
  { name: "phone", placeholder: "Phone *", required: true, tag: "input" },
];

let root: Root;
let host: HTMLElement;
const scroll = vi.fn();

function type(selector: string, value: string) {
  const el = host.querySelector<HTMLInputElement>(selector)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

async function send(status: number, body: unknown) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
  await act(async () => {
    root.render(createElement(V3LeadForm, { id: "v3-form", fields: FIELDS, submitLabel: "Send" }));
  });
  await act(async () => {
    type('input[autocomplete="name"]', "Ana Lopez");
    type('input[type="tel"]', "213-555-0100");
  });
  await act(async () => {
    host.querySelector("form")!.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
  });
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  await act(async () => {});
}

describe("the thank-you message of the enquiry form", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    scroll.mockClear();
    HTMLElement.prototype.scrollIntoView = scroll;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("is brought into view, once, and takes focus", async () => {
    await send(200, { ok: true, persisted: true });
    const box = host.querySelector<HTMLElement>('[role="status"]')!;
    expect(box.textContent).toContain("Thank you, Ana.");
    expect(box.id).toBe("v3-form");
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll.mock.contexts[0]).toBe(box);
    expect(scroll).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
    expect(document.activeElement).toBe(box);
  });

  it("does not animate the move for a visitor who asked for less motion", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    await send(200, { ok: true, persisted: true });
    expect(scroll).toHaveBeenCalledWith({ behavior: "auto", block: "center" });
  });

  it("leaves the page where it is when the send is refused", async () => {
    await send(400, { ok: false, error: "turnstile-failed" });
    expect(host.querySelector("form")).not.toBeNull();
    expect(scroll).not.toHaveBeenCalled();
  });
});
