/**
 * The HTML shell of every email a person outside the firm reads: the plain-text body, then the
 * firm's signature line and the advertising and general disclaimers. One function, so the admin's
 * reply, a sent draft and the instant note all carry the same footer.
 */
import { DISCLAIMERS, FIRM, FIRM_FULL_ADDRESS } from "@/lib/constants";

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderClientEmailHtml(body: string): string {
  const safe = escapeHtml(body).replace(/\n/g, "<br/>");
  return `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#1a1a2e">
${safe}
</div>
<hr style="border:none;border-top:1px solid #e5e5ea;margin:24px 0"/>
<p style="font-size:12px;line-height:1.5;color:#6b7280">
${escapeHtml(FIRM.legalName)} · ${escapeHtml(FIRM_FULL_ADDRESS)} · ${escapeHtml(FIRM.phone)}<br/>
${escapeHtml(DISCLAIMERS.advertising)} ${escapeHtml(DISCLAIMERS.general)}
</p>`;
}
