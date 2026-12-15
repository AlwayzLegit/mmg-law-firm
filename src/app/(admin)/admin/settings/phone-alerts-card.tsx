"use client";

import * as React from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

import { removePushDevice, savePushSubscription, sendTestPush } from "./push-actions";

export type PhoneDevice = {
  id: string;
  label: string;
  added: string;
  lastOk: string | null;
  lastError: string | null;
};

function b64uToBytes(s: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function deviceLabel(): string {
  const ua = navigator.userAgent;
  const os = /iPhone|iPad/.test(ua)
    ? "iPhone"
    : /Android/.test(ua)
      ? "Android"
      : /Mac OS X/.test(ua)
        ? "Mac"
        : /Windows/.test(ua)
          ? "Windows"
          : "Phone";
  return `${os} browser`;
}

const IPHONE_LINE =
  "On iPhone, add the desk to your Home Screen first (Share, then Add to Home Screen, iOS 16.4 or later), then open it from there.";

/**
 * Settings › Phone alerts (OPS-495, from JetNine OPS-473). "Alert this phone" asks the browser's
 * permission, registers the desk service worker (/desk-sw.js, scope /admin), subscribes with the
 * site's public key and saves the subscription for the signed-in admin. The private key never
 * reaches a page.
 */
function noSubscribe(): () => void {
  return () => {};
}

export default function PhoneAlertsCard({
  publicKey,
  alertsOn,
  devices,
}: {
  publicKey: string | null;
  alertsOn: boolean;
  devices: PhoneDevice[];
}) {
  const [list, setList] = React.useState(devices);
  const [note, setNote] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  // Read once on the device; the server render assumes support so the button never flickers away.
  const supported = React.useSyncExternalStore(
    noSubscribe,
    () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window,
    () => true,
  );
  const [pending, start] = React.useTransition();

  function enable() {
    setError(null);
    setNote(null);
    start(async () => {
      try {
        const permission = await Notification.requestPermission();
        if (permission !== "granted") {
          setError("Notifications are blocked for this site. Allow them in the browser settings, then press the button again.");
          return;
        }
        const reg = await navigator.serviceWorker.register("/desk-sw.js", { scope: "/admin" });
        await navigator.serviceWorker.ready;
        const existing = await reg.pushManager.getSubscription();
        const sub =
          existing ??
          (await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: b64uToBytes(publicKey as string),
          }));
        const json = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
        const label = deviceLabel();
        const r = await savePushSubscription({
          endpoint: json.endpoint ?? "",
          p256dh: json.keys?.p256dh ?? "",
          auth: json.keys?.auth ?? "",
          deviceLabel: label,
        });
        if (!r.ok) {
          setError(r.error);
          return;
        }
        setNote("This device is added. Press Send a test alert to check it.");
        const id = r.id;
        if (id) {
          setList((l) =>
            l.some((d) => d.id === id) ? l : [...l, { id, label, added: "just now", lastOk: null, lastError: null }],
          );
        }
      } catch {
        setError(`This browser could not turn on alerts. ${IPHONE_LINE}`);
      }
    });
  }

  function test() {
    setError(null);
    setNote(null);
    start(async () => {
      const r = await sendTestPush();
      if (r.ok) setNote(r.message ?? "Sent.");
      else setError(r.error);
    });
  }

  function remove(id: string) {
    setError(null);
    setNote(null);
    start(async () => {
      const r = await removePushDevice(id);
      if (r.ok) setList((l) => l.filter((d) => d.id !== id));
      else setError(r.error);
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Phone alerts</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-3 text-sm">
        {!publicKey ? (
          <p className="text-muted-foreground">Phone alerts are not set up yet.</p>
        ) : (
          <>
            <p className="text-muted-foreground">
              Get an alert on this device the moment a lead comes in, when its reply draft is ready
              for approval, when a lead texts back, and when a lead waits past 15 minutes. Alerts
              never show a name, number or message.
              {alertsOn ? "" : " Lead alerts are switched off for now; the test alert still works."}
            </p>
            {!supported ? (
              <p className="text-muted-foreground">This browser cannot show alerts. {IPHONE_LINE}</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                <Button type="button" onClick={enable} disabled={pending}>
                  Alert this phone
                </Button>
                <Button type="button" variant="outline" onClick={test} disabled={pending}>
                  Send a test alert
                </Button>
              </div>
            )}
            <p className="text-xs text-muted-foreground">{IPHONE_LINE}</p>
            <div aria-live="polite" className="min-h-5">
              {note ? <span>{note}</span> : null}
              {error ? (
                <span role="alert" className="text-destructive">
                  {error}
                </span>
              ) : null}
            </div>
            {list.length > 0 ? (
              <ul className="divide-y divide-border">
                {list.map((d) => (
                  <li key={d.id} className="flex items-center justify-between gap-4 py-2">
                    <div className="min-w-0">
                      <div className="font-medium">{d.label}</div>
                      <div className="text-xs text-muted-foreground">
                        Added {d.added}
                        {d.lastError
                          ? `. Last alert did not arrive (${d.lastError}).`
                          : d.lastOk
                            ? `. Last alert ${d.lastOk}.`
                            : ""}
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => remove(d.id)}
                      disabled={pending}
                      aria-label={`Remove ${d.label}`}
                    >
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
