"use client";

import * as React from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";

import { attachHeld, dismissHeld, type HeldActionResult } from "./actions";

/** The two presses on a held message. Attach shows only when its address named an enquiry. */
export default function HeldActions({ id, canAttach }: { id: string; canAttach: boolean }) {
  const [pending, startTransition] = React.useTransition();

  function run(action: (f: FormData) => Promise<HeldActionResult>, done: string) {
    const form = new FormData();
    form.set("id", id);
    startTransition(async () => {
      const result = await action(form);
      if (result.ok) toast.success(done);
      else toast.error(result.error);
    });
  }

  return (
    <div className="flex flex-wrap gap-2">
      {canAttach ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={pending}
          onClick={() => run(attachHeld, "Attached to the enquiry")}
        >
          Attach to the enquiry
        </Button>
      ) : null}
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={pending}
        onClick={() => run(dismissHeld, "Dismissed")}
      >
        Dismiss
      </Button>
    </div>
  );
}
