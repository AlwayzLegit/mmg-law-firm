import Link from "next/link";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { inviteLifetimeText } from "@/lib/auth/invite-ttl";
import { authProvider } from "@/lib/auth/provider";
import { requireAdmin } from "@/lib/auth/require-admin";
import { linkOnlyUserIds } from "@/lib/auth/session";
import { FIRM, FIRM_FULL_ADDRESS } from "@/lib/constants";
import { getFirmSettings } from "@/lib/data/firm-settings";
import { replySettingsView } from "@/lib/leads/replies/site";
import { deviceStore, pushAlertsOn, vapidPublicKey } from "@/lib/push/site";
import { listForUser } from "@/lib/push/subscriptions";
import { getServerSupabase } from "@/lib/supabase/server";

import AdminRowActions from "./admin-row-actions";
import DisplayNameForm from "./display-name-form";
import InviteForm from "./invite-form";
import LeadRepliesCard from "./lead-replies-card";
import PhoneAlertsCard, { type PhoneDevice } from "./phone-alerts-card";
import SecurityCard from "./security-card";

export default async function AdminSettingsPage() {
  const { user, profile } = await requireAdmin();
  const supabase = await getServerSupabase();
  const [{ data: admins }, settings] = await Promise.all([
    supabase
      .from("admin_profiles")
      .select("user_id, role, full_name, created_at, password_set")
      .order("created_at", { ascending: true }),
    getFirmSettings(),
  ]);
  const betterAuth = authProvider() === "better-auth";
  const lifetime = inviteLifetimeText(betterAuth);
  // OPS-813: an admin with no password at all signs in by emailed link.
  const linkOnly = await linkOnlyUserIds((admins ?? []).map((a) => a.user_id));
  const [publicKey, alertsOn, phoneDevices, replyView] = await Promise.all([
    vapidPublicKey(),
    pushAlertsOn(),
    myPhoneDevices(user.id),
    replySettingsView(),
  ]);

  return (
    <div>
      <h1 className="font-display text-2xl font-medium tracking-tight">
        Settings
      </h1>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Your account</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-2 text-sm">
            <DisplayNameForm current={profile.full_name ?? ""} />
            <Row label="Email" value={user.email ?? "—"} />
            <Row label="Role" value={profile.role} />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-baseline justify-between text-base">
              <span>Firm</span>
              <Link
                href="/admin/settings/firm"
                className="text-primary text-xs font-normal hover:underline"
              >
                Edit →
              </Link>
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-2 text-sm">
            <Row label="Legal name" value={FIRM.legalName} />
            <Row label="Phone" value={FIRM.phone} />
            <Row label="Email" value={FIRM.email} />
            <Row label="Address" value={FIRM_FULL_ADDRESS} />
            <Row label="CA Bar #" value={FIRM.barNumber} />
            <Row
              label="Founded"
              value={settings.founded_year?.toString() ?? "—"}
            />
          </CardContent>
        </Card>
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <SecurityCard
          password={
            !betterAuth ? "new-only" : linkOnly.has(user.id) ? "by-link" : "current"
          }
        />
        <PhoneAlertsCard publicKey={publicKey} alertsOn={alertsOn} devices={phoneDevices} />
        {profile.role === "owner" ? (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">API keys</CardTitle>
            </CardHeader>
            <CardContent className="text-sm">
              <p className="text-muted-foreground">
                Scoped bearer tokens for the admin API — the content agent, n8n,
                scripts. Each key has its own scopes, rate limit and audit trail.
              </p>
              <Link
                href="/admin/settings/api-keys"
                className="text-primary mt-3 inline-block font-medium hover:underline"
              >
                Manage API keys →
              </Link>
            </CardContent>
          </Card>
        ) : null}
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Communications</CardTitle>
          </CardHeader>
          <CardContent className="text-sm">
            <p className="text-muted-foreground">
              Manage the canned SMS and email templates used in the lead
              Communications panel.
            </p>
            <Link
              href="/admin/settings/templates"
              className="text-primary mt-3 inline-block font-medium hover:underline"
            >
              Edit message templates →
            </Link>
          </CardContent>
        </Card>
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Admins</CardTitle>
          </CardHeader>
          <CardContent>
            {admins && admins.length > 0 ? (
              <ul className="divide-border divide-y">
                {admins.map((a) => (
                  <li
                    key={a.user_id}
                    className="flex items-center justify-between gap-3 py-3 text-sm"
                  >
                    <div>
                      <p className="font-medium">
                        {a.full_name ?? "(no name)"}
                      </p>
                      <p className="text-muted-foreground text-xs">
                        {a.password_set ? (
                          <>
                            {linkOnly.has(a.user_id) ? (
                              <>
                                <span className="bg-secondary text-foreground rounded-md px-1.5 py-0.5 font-medium">
                                  Emailed link
                                </span>{" "}
                                ·{" "}
                              </>
                            ) : null}
                            Joined{" "}
                            {new Date(a.created_at).toLocaleDateString("en-US")}
                          </>
                        ) : (
                          <>
                            <span className="bg-secondary text-foreground rounded-md px-1.5 py-0.5 font-medium">
                              Invite pending
                            </span>{" "}
                            · sent{" "}
                            {new Date(a.created_at).toLocaleDateString("en-US")}
                          </>
                        )}
                      </p>
                    </div>
                    {profile.role === "owner" ? (
                      <AdminRowActions
                        userId={a.user_id}
                        role={a.role}
                        isSelf={a.user_id === user.id}
                        pending={!a.password_set}
                        linkSignIn={betterAuth}
                        lifetime={lifetime}
                      />
                    ) : (
                      <span className="bg-secondary rounded-md px-2 py-0.5 text-xs font-medium capitalize">
                        {a.role}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground text-sm">
                No admins recorded.
              </p>
            )}
          </CardContent>
        </Card>

        {replyView ? (
          <LeadRepliesCard view={{ ...replyView, isOwner: profile.role === "owner" }} />
        ) : null}

        {profile.role === "owner" ? (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Invite a new admin</CardTitle>
            </CardHeader>
            <CardContent>
              <InviteForm lifetime={lifetime} />
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Inviting admins</CardTitle>
            </CardHeader>
            <CardContent className="text-muted-foreground text-sm">
              Only owners can invite new admins. Ask the firm owner if you need
              access added.
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid grid-cols-[120px_1fr] items-baseline gap-2">
      <span className="text-muted-foreground text-xs font-medium tracking-[0.18em] uppercase">
        {label}
      </span>
      <span>{value}</span>
    </div>
  );
}

const PACIFIC: Intl.DateTimeFormatOptions = {
  timeZone: "America/Los_Angeles",
  dateStyle: "medium",
  timeStyle: "short",
};

/** The signed-in admin's own alert devices (OPS-495): labels and times only, never the keys. */
async function myPhoneDevices(userId: string): Promise<PhoneDevice[]> {
  try {
    const store = await deviceStore();
    if (!store) return [];
    const rows = await listForUser(store, userId);
    const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-US", PACIFIC) : null);
    return rows.map((r) => ({
      id: r.id,
      label: r.deviceLabel,
      added: when(r.createdAt) ?? "",
      lastOk: when(r.lastOkAt),
      lastError: r.lastError,
    }));
  } catch {
    return [];
  }
}
