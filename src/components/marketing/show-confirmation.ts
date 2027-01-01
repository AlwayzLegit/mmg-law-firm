/**
 * Brings the thank-you message into view after an enquiry is sent, and moves focus to it.
 * The message takes the form's place and is much shorter, so a visitor who pressed the button
 * at the foot of the form was left looking at blank space below it, with no sign it was sent.
 * Used as a ref on the message's own box, so it runs once, when the box first appears.
 */
export function showConfirmation(box: HTMLElement | null): void {
  if (!box) return;
  const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  // Focus first, without its own jump: a keyboard or screen reader user goes on from here.
  box.focus({ preventScroll: true });
  box.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "center" });
}
