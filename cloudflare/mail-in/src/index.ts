/**
 * mmg-law-mail-in (and its staging twin mmg-law-mail-in-staging): the Email Worker behind the
 * per-enquiry Reply-To addresses, reply+<token>@inbox.mmg-lawfirm.com (staging:
 * inbox-staging.mmg-lawfirm.com). Same shape as jetnine-mail-in in this account.
 *
 * It does one thing: reads a message Cloudflare Email Routing hands it, takes out the few
 * parts the site needs, and gives them to the site through a service binding (entry point
 * MailIn of the site's Worker, cloudflare/worker.ts). It decides nothing about where a message
 * belongs and holds no secret: the token check, the sender check, the thread and the holding
 * list all live in the site (src/lib/leads/replies/inbound.ts).
 *
 * Nothing is kept here. No raw copy, no attachment: only their count is passed on, so the
 * admin can ask the sender for a document another way. No address, subject or text is logged.
 *
 * Not deployed by any workflow yet. docs/lead-replies.md lists the DNS records and the steps.
 */
import PostalMime from "postal-mime";

import { firstHeaderField, htmlToText } from "../../../src/lib/leads/replies/mail-parse";

/** Larger than any plain reply; a bigger message is refused, not truncated. */
const MAX_BYTES = 10 * 1024 * 1024;
/** Authentication-Results sits at the very top; the first 64 KB always holds the header block. */
const HEAD_BYTES = 64 * 1024;

type SiteBinding = {
  deliver(mail: {
    to: string;
    from: string;
    subject: string | null;
    text: string | null;
    messageId: string | null;
    authResults: string | null;
    attachmentCount: number;
  }): Promise<{ ok: boolean; outcome?: string }>;
};

type Env = { SITE: SiteBinding };

type InboundMessage = {
  readonly from: string;
  readonly to: string;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
};

const worker = {
  async email(message: InboundMessage, env: Env): Promise<void> {
    if (message.rawSize > MAX_BYTES) {
      message.setReject("Message too large. Please reply with text only.");
      return;
    }
    const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
    const parsed = await PostalMime.parse(raw);
    const head = new TextDecoder().decode(raw.subarray(0, HEAD_BYTES));

    const text = parsed.text?.trim() ? parsed.text : parsed.html ? htmlToText(parsed.html) : "";
    const result = await env.SITE.deliver({
      to: message.to,
      // The From header is the address the sender check (DMARC) vouches for.
      from: parsed.from?.address || message.from,
      subject: parsed.subject ?? null,
      text: text.slice(0, 100_000),
      messageId: parsed.messageId ?? null,
      authResults: firstHeaderField(head, "authentication-results"),
      attachmentCount: parsed.attachments?.length ?? 0,
    });

    if (!result.ok) {
      // Thrown, so Email Routing reports a temporary failure and the sending server retries.
      console.error(`[mail-in] the site did not store a message: ${result.outcome ?? "unknown"}`);
      throw new Error("mail not stored");
    }
    console.log(`[mail-in] ${result.outcome ?? "stored"}`);
  },

  async fetch(): Promise<Response> {
    return new Response("Not found", { status: 404 });
  },
};

export default worker;
