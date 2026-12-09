/**
 * Retry for the new-lead notification email (audit MMG-M9).
 *
 * The firm hears of a new enquiry by one Resend email, sent after the
 * response. A failed send was only logged. It is now tried up to three times,
 * 2 and then 8 seconds apart, which covers a passing error at Resend or on
 * the network and stays well inside the time a Worker keeps running after
 * the response. The SLA alert 15 minutes later is the next chance after
 * that. A send that threw counts as a failed try; nothing here throws.
 */
export const NOTIFY_RETRY_DELAYS_MS = [2_000, 8_000];

export type SendResult = { ok: boolean; id?: string; error?: string };

export async function sendWithRetry(
  send: () => Promise<SendResult>,
  {
    delays = NOTIFY_RETRY_DELAYS_MS,
    sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  }: { delays?: number[]; sleep?: (ms: number) => Promise<void> } = {},
): Promise<SendResult & { tries: number }> {
  let last: SendResult = { ok: false, error: "not sent" };
  for (let i = 0; i <= delays.length; i++) {
    if (i > 0) await sleep(delays[i - 1]!);
    try {
      last = await send();
    } catch (err) {
      last = { ok: false, error: err instanceof Error ? err.message : "unknown" };
    }
    if (last.ok) return { ...last, tries: i + 1 };
  }
  return { ...last, tries: delays.length + 1 };
}
