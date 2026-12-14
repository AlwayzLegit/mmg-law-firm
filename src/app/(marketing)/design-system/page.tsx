import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { DesignSystemPreview } from "@/components/ds/preview";
import { designPreviewHidden } from "@/components/ds/preview-gate";

// Staging only (OPS-641): production answers 404, and every page is noindex.
export const metadata: Metadata = {
  title: "Design system preview",
  robots: { index: false, follow: false },
};

export default function Page() {
  if (designPreviewHidden()) notFound();
  return <DesignSystemPreview locale="en" />;
}
