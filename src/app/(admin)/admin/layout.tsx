import AdminShell from "@/components/admin/admin-shell";
import { requireAdmin } from "@/lib/auth/require-admin";
import { navBadges } from "@/lib/leads/replies/site";

export const metadata = {
  title: "Admin",
  robots: { index: false, follow: false },
  // OPS-495: the admin installs as the "MMG Law Firm Desk" app (scope /admin).
  manifest: "/desk-manifest.webmanifest",
  appleWebApp: { capable: true, title: "MMG Desk", statusBarStyle: "black-translucent" as const },
  icons: { apple: "/desk-icon-192.png" },
};

export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { profile } = await requireAdmin();
  return (
    <AdminShell name={profile.full_name} role={profile.role} badges={await navBadges()}>
      {children}
    </AdminShell>
  );
}
