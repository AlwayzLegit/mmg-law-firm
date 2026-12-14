"use client";

import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";

/** Chrome's install event. Not in the DOM typings yet. */
type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

const DISMISS_KEY = "mmg-desk-install-dismissed";

type Mode = "hidden" | "prompt" | "ios" | "android";

/**
 * "Install app" bar for the admin desk (OPS-495, from JetNine OPS-473). Browsers do not show an
 * install button inside the page, so this does.
 * - Registers the desk service worker (/desk-sw.js, scope /admin) on every admin visit, so the
 *   worker is ready before anyone presses Alert this phone.
 * - Chrome and Edge: keeps the beforeinstallprompt event and shows Install app, which opens the
 *   browser's own install dialog.
 * - iPhone Safari: no install event exists, so it says Share, then Add to Home Screen.
 * - Android without the event: points at the browser menu.
 * Hidden once the desk runs as the installed app, or after Not now on this device.
 */
export default function DeskInstall() {
  const [mode, setMode] = useState<Mode>("hidden");
  const [promptEvent, setPromptEvent] = useState<InstallPromptEvent | null>(null);

  useEffect(() => {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/desk-sw.js", { scope: "/admin" }).catch(() => {
        // The admin works without it; Alert this phone registers again and reports any problem.
      });
    }

    const installed =
      window.matchMedia("(display-mode: standalone)").matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true;
    let dismissed = false;
    try {
      dismissed = window.localStorage.getItem(DISMISS_KEY) === "1";
    } catch {
      // Private mode: show the bar.
    }
    if (installed || dismissed) return;

    const ua = navigator.userAgent;
    const isIos = /iPhone|iPad|iPod/.test(ua) || (ua.includes("Macintosh") && navigator.maxTouchPoints > 1);
    const isAndroid = /Android/.test(ua);

    const onPrompt = (e: Event) => {
      e.preventDefault();
      setPromptEvent(e as InstallPromptEvent);
      setMode("prompt");
    };
    const onInstalled = () => setMode("hidden");
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (isIos) timer = setTimeout(() => setMode("ios"), 0);
    else if (isAndroid) timer = setTimeout(() => setMode((m) => (m === "hidden" ? "android" : m)), 2500);

    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
      if (timer) clearTimeout(timer);
    };
  }, []);

  if (mode === "hidden") return null;

  function dismiss() {
    try {
      window.localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      // Nothing to keep; hide for this visit.
    }
    setMode("hidden");
  }

  async function install() {
    if (!promptEvent) return;
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    setPromptEvent(null);
    if (choice.outcome === "accepted") setMode("hidden");
  }

  return (
    <div className="border-border bg-secondary text-secondary-foreground flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-sm sm:px-6">
      <span className="min-w-0">
        {mode === "prompt" ? "Install the MMG Law Firm Desk app for one-tap access and lead alerts." : null}
        {mode === "ios"
          ? "Install the desk: tap Share, then Add to Home Screen, then open MMG Desk from your Home Screen."
          : null}
        {mode === "android"
          ? "Install the desk: open the browser menu, then Install app or Add to home screen."
          : null}
      </span>
      <span className="flex gap-2">
        {mode === "prompt" ? (
          <Button type="button" size="sm" onClick={install}>
            Install app
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="outline" onClick={dismiss}>
          Not now
        </Button>
      </span>
    </div>
  );
}
