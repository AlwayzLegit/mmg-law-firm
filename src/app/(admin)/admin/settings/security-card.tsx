"use client";

import * as React from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import PasswordForm from "@/components/admin/password-form";

import { emailOwnPasswordLink, signOutOtherDevices } from "./actions";

export default function SecurityCard({
  password,
}: {
  /** "current": ask for the current password. "by-link": there is none yet, so
   *  a link goes to the admin's own mailbox. "new-only": the Supabase path. */
  password: "current" | "by-link" | "new-only";
}) {
  const [busy, setBusy] = React.useState(false);

  async function onEmailLink() {
    setBusy(true);
    try {
      const res = await emailOwnPasswordLink();
      if (!res.ok) toast.error(res.error);
      else toast.success("Check your email for a link. It works once, for an hour.");
    } catch (err) {
      console.error(err);
      toast.error("Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  async function onSignOutOthers() {
    setBusy(true);
    try {
      const res = await signOutOtherDevices();
      if (!res.ok) toast.error(res.error);
      else toast.success("Other devices signed out.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Security</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-5">
        <div>
          <p className="text-sm font-medium">
            {password === "by-link" ? "Password" : "Change password"}
          </p>
          {password === "by-link" ? (
            <>
              <p className="mt-1 text-xs text-muted-foreground">
                You sign in with an emailed link and have no password. To add
                one, open the link we email you and choose it there. Emailed
                links keep working either way.
              </p>
              <Button
                type="button"
                variant="outline"
                onClick={onEmailLink}
                disabled={busy}
                className="mt-3 w-fit"
              >
                Email me a link
              </Button>
            </>
          ) : (
            <PasswordForm
              idPrefix="security"
              askCurrent={password === "current"}
              className="mt-2 grid gap-3"
            />
          )}
          {password === "current" ? (
            <button
              type="button"
              onClick={onEmailLink}
              disabled={busy}
              className="text-primary mt-2 text-xs hover:underline"
            >
              Forgot it? Email me a reset link
            </button>
          ) : null}
        </div>

        <div className="border-t border-border pt-4">
          <p className="text-sm font-medium">Other sessions</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Sign out every other browser and device that is signed in as you.
            Use it if you lost a device or signed in somewhere shared.
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={onSignOutOthers}
            disabled={busy}
            className="mt-3 w-fit"
          >
            Sign out other devices
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
