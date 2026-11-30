import { describe, expect, it, vi } from "vitest";
import { newPollState, pollOnce } from "@/lib/channel/photon-poll";

const config = { apiKey: "pho_sk_test", projectId: "pho_prj_1", webhookSecret: "whsec_x" };
const NOW = Date.parse("2026-11-15T16:30:00Z");

const msg = (id: string, createdAt: string, over: Record<string, unknown> = {}) => ({
  id,
  createdAt,
  status: "received",
  sentBy: { kind: "human", handle: "+15550001111" },
  content: { type: "text", text: id },
  ...over,
});

const fetchOf = (items: unknown[], status = 200) =>
  vi.fn(async () => Response.json({ items }, { status })) as unknown as typeof fetch;

describe("polling Photon for new texts", () => {
  it("hands over only new texts from people, oldest first, once", async () => {
    const state = newPollState(NOW);
    const items = [
      msg("new2", "2026-11-15T16:30:20Z"),
      msg("new1", "2026-11-15T16:30:10Z"),
      msg("old", "2026-11-15T16:29:00Z"),
      msg("agent", "2026-11-15T16:30:15Z", { sentBy: { kind: "agent" } }),
      msg("sent", "2026-11-15T16:30:16Z", { status: "delivered" }),
    ];
    const seen: string[] = [];
    const onEvent = async (e: unknown) => {
      seen.push((e as { data: { object: { id: string } } }).data.object.id);
    };
    expect(await pollOnce(config, state, onEvent, fetchOf(items))).toBe(2);
    expect(seen).toEqual(["new1", "new2"]);
    // The same texts on the next poll are not handled again.
    expect(await pollOnce(config, state, onEvent, fetchOf(items))).toBe(0);
    expect(seen).toHaveLength(2);
  });

  it("wraps each message as a webhook-shaped event with auth", async () => {
    const f = fetchOf([msg("m1", "2026-11-15T16:31:00Z")]);
    const events: unknown[] = [];
    await pollOnce(config, newPollState(NOW), async (e) => void events.push(e), f);
    expect(events[0]).toMatchObject({ type: "message.received", data: { object: { id: "m1" } } });
    const [url, init] = (f as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api.photon.codes/v1/projects/pho_prj_1/messages?limit=20");
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer pho_sk_test");
  });

  it("returns -1 instead of throwing when Photon fails, and keeps going if a handler throws", async () => {
    expect(await pollOnce(config, newPollState(NOW), async () => {}, fetchOf([], 500))).toBe(-1);
    const down = vi.fn(async () => {
      throw new Error("network");
    }) as unknown as typeof fetch;
    expect(await pollOnce(config, newPollState(NOW), async () => {}, down)).toBe(-1);
    let n = 0;
    const items = [msg("a", "2026-11-15T16:31:00Z"), msg("b", "2026-11-15T16:31:05Z")];
    await pollOnce(
      config,
      newPollState(NOW),
      async () => {
        n += 1;
        throw new Error("handler");
      },
      fetchOf(items),
    );
    expect(n).toBe(2);
  });
});
