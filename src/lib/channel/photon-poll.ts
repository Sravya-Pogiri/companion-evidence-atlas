// Server only. An alternative to the webhook: ask Photon for new messages on a timer.
//
// Useful when the webhook cannot reach this machine (no tunnel, a stuck destination). It uses
// GET /v1/projects/{id}/messages, which returns the same message objects the webhook carries
// at data.object, so each one is handed to the channel as if it had arrived by webhook.
// Only messages created after polling started are handled, so old history is never replayed.
import type { PhotonConfig } from "./photon.server";

const DEFAULT_BASE_URL = "https://api.photon.codes";

export interface PollState {
  /** Messages created before this (ms since epoch) are ignored. */
  since: number;
  /** Message ids already handed over, so each text is handled once. */
  seen: Set<string>;
}

export function newPollState(now: number = Date.now()): PollState {
  return { since: now, seen: new Set() };
}

type Rec = Record<string, unknown>;

/**
 * One poll. Returns how many new messages were handed to `onEvent`. Never throws: a failed poll
 * returns -1 so the caller can log it and try again.
 */
export async function pollOnce(
  config: PhotonConfig,
  state: PollState,
  onEvent: (event: unknown) => Promise<unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  let items: Rec[];
  try {
    const url = `${config.baseUrl ?? DEFAULT_BASE_URL}/v1/projects/${encodeURIComponent(config.projectId)}/messages?limit=20`;
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${config.apiKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return -1;
    const body = (await response.json()) as { items?: unknown };
    items = Array.isArray(body.items) ? (body.items as Rec[]) : [];
  } catch {
    return -1;
  }

  // Oldest first, so replies keep the order people texted in.
  const fresh = items
    .filter((m) => {
      const id = typeof m["id"] === "string" ? m["id"] : "";
      const sentBy = (m["sentBy"] ?? {}) as Rec;
      const created = Date.parse(String(m["createdAt"] ?? m["timestamp"] ?? ""));
      return (
        id !== "" &&
        !state.seen.has(id) &&
        sentBy["kind"] === "human" &&
        m["status"] === "received" &&
        Number.isFinite(created) &&
        created >= state.since
      );
    })
    .sort((a, b) => Date.parse(String(a["createdAt"])) - Date.parse(String(b["createdAt"])));

  for (const m of fresh) {
    state.seen.add(String(m["id"]));
    try {
      await onEvent({ type: "message.received", data: { object: m } });
    } catch {
      // The channel reports its own errors; keep going with the rest.
    }
  }
  if (state.seen.size > 500) state.seen = new Set([...state.seen].slice(-200));
  return fresh.length;
}

/** Starts polling every `everyMs`. Returns a function that stops it. */
export function startPolling(
  config: PhotonConfig,
  everyMs: number,
  onEvent: (event: unknown) => Promise<unknown>,
  log: (message: string) => void = console.warn,
): () => void {
  const state = newPollState();
  let busy = false;
  let failures = 0;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const n = await pollOnce(config, state, onEvent);
      if (n < 0) {
        failures += 1;
        if (failures === 1 || failures % 20 === 0)
          log("photon: polling for messages failed; will retry.");
      } else {
        failures = 0;
      }
    } finally {
      busy = false;
    }
  }, everyMs);
  return () => clearInterval(timer);
}
