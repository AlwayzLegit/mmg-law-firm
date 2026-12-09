import { describe, expect, it, vi } from "vitest";

import { NOTIFY_RETRY_DELAYS_MS, sendWithRetry } from "./retry";

// Audit MMG-M9: a passing failure no longer loses the new-lead email.
describe("sendWithRetry", () => {
  const noWait = async () => {};

  it("sends once when the first try works", async () => {
    const send = vi.fn().mockResolvedValue({ ok: true, id: "e1" });
    expect(await sendWithRetry(send, { sleep: noWait })).toEqual({ ok: true, id: "e1", tries: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("tries again after a failure or a throw, waiting 2 and then 8 seconds", async () => {
    const waits: number[] = [];
    const send = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: "rate limited" })
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce({ ok: true, id: "e3" });
    const result = await sendWithRetry(send, {
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(result).toEqual({ ok: true, id: "e3", tries: 3 });
    expect(waits).toEqual(NOTIFY_RETRY_DELAYS_MS);
    expect(NOTIFY_RETRY_DELAYS_MS).toEqual([2000, 8000]);
  });

  it("gives up after three tries and returns the last error, never throwing", async () => {
    const send = vi.fn().mockResolvedValue({ ok: false, error: "down" });
    expect(await sendWithRetry(send, { sleep: noWait })).toEqual({
      ok: false,
      error: "down",
      tries: 3,
    });
    expect(send).toHaveBeenCalledTimes(3);
  });
});
