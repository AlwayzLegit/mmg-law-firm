import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { areaName, openIntakeItems } from "@/lib/leads/intake-prep";
import type { StoredPrep } from "@/lib/leads/intake-prep-store";
import type { IntakeChecklist } from "@/lib/leads/limitations";

/**
 * OPS-497: the staff-only prep note on a lead. It shows the matter the person picked (or the AI's
 * read of what they wrote, marked as such), the dates they wrote as exact quotes, and the intake
 * checklist items still open. It names no deadline, value or law (the Deadline card stays as it
 * is), is never sent to the person and the attorney decides.
 */
export default function IntakePrepCard({
  pickedArea,
  prep,
  intake,
}: {
  /** The practice area slug stored on the lead, or null. */
  pickedArea: string | null;
  /** The stored note, or null while the flag is off, the call failed or none was made. */
  prep: StoredPrep | null;
  intake: IntakeChecklist;
}) {
  const picked = areaName(pickedArea);
  const likely = areaName(prep?.likelyArea ?? null);
  const open = openIntakeItems(intake);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Intake prep (staff only)</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-3 text-sm">
        <div>
          <p className="text-muted-foreground text-xs">Matter</p>
          {picked ? (
            <p>{picked} (picked on the form)</p>
          ) : likely ? (
            <p>
              Likely from what they wrote: {likely}{" "}
              <span className="text-muted-foreground text-xs">
                (AI read, check it)
              </span>
            </p>
          ) : (
            <p className="text-muted-foreground">Not clear yet</p>
          )}
        </div>

        <div>
          <p className="text-muted-foreground text-xs">Dates they mention</p>
          {prep ? (
            prep.dates.length > 0 ? (
              <ul className="grid gap-1">
                {prep.dates.map((d) => (
                  <li key={d.quote}>
                    “{d.quote}”{" "}
                    <span className="text-muted-foreground text-xs">
                      ({d.kind})
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground">None in what they wrote</p>
            )
          ) : (
            <p className="text-muted-foreground">No prep note for this lead</p>
          )}
        </div>

        <div>
          <p className="text-muted-foreground text-xs">
            Still open on the checklist
          </p>
          {open.length > 0 ? (
            <ul className="list-disc pl-5">
              {open.map((label) => (
                <li key={label}>{label}</li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">Everything is collected</p>
          )}
        </div>

        <p className="text-muted-foreground text-xs">
          For staff. Not legal advice; the attorney decides.
        </p>
      </CardContent>
    </Card>
  );
}
