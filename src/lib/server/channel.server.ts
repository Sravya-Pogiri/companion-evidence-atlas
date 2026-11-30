// Server only. Chooses the channel from env and, for Photon, holds the case state the page mirrors.
//
//   CASELENS_CHANNEL=simulated   (default) the page runs the conversation itself.
//   CASELENS_CHANNEL=photon      iMessage through Photon. Needs PHOTON_API_KEY, PHOTON_PROJECT_ID
//                                and PHOTON_WEBHOOK_SECRET. If any is missing it falls back to simulated.
//   TEAM_NUMBERS                 who may text the line (phone numbers, comma separated). Empty lets nobody in.
//   PHOTON_POLL_MS               optional: fetch new texts from Photon every N ms instead of (or as well as)
//                                waiting for the webhook. Needs no tunnel. Try 3000.
//   PHOTON_BATCH_MS              how long to wait for more messages before answering (default 5000).
//
// The state is in this server process's memory (kept across dev reloads). It is lost on restart,
// and a serverless host may run more than one copy. That is fine for a demo, not for production.
import { gatewayLlm } from "@/lib/agent/llm.server";
import type { PipelineState } from "@/lib/agent/pipeline";
import { connectAgent } from "@/lib/agent/runner";
import { readAttachment } from "@/lib/agent/extract.server";
import { parseTeamNumbers } from "@/lib/channel/allowlist";
import { startPolling } from "@/lib/channel/photon-poll";
import { PhotonChannel } from "@/lib/channel/photon.server";
import type { Decisions } from "@/lib/deadlines";
import { cachedCaseDeadline, loadCalendar } from "./calendar.server";
import { startReminderLoop } from "./reminders.server";
import { CONVERSATION, ITEMS, type ChatMessage } from "@/lib/sample-case";

export type ChannelMode = "simulated" | "photon";

export interface ServerCaseState extends PipelineState {
  messages: ChatMessage[];
  busy: boolean;
}

export interface PhotonRuntime {
  channel: PhotonChannel;
  webhookSecret: string;
  state: ServerCaseState;
  seenWebhookIds: Set<string>;
  /** Review decisions, copied up from the page so reminders skip what a person already settled. */
  decisions: Decisions;
  /** Reminders already sent. */
  sent: Set<string>;
}

const g = globalThis as { __caselensPhoton?: PhotonRuntime | null };

export function channelInfo(): { mode: ChannelMode; note?: string } {
  const wanted = (process.env["CASELENS_CHANNEL"] ?? "simulated").trim().toLowerCase();
  if (wanted !== "photon") return { mode: "simulated" };
  const missing = ["PHOTON_API_KEY", "PHOTON_PROJECT_ID", "PHOTON_WEBHOOK_SECRET"].filter(
    (k) => !process.env[k],
  );
  if (missing.length > 0) return { mode: "simulated", note: `Photon needs ${missing.join(", ")}.` };
  return { mode: "photon" };
}

/** The Photon runtime, or null when the simulated channel is in use. */
export function getPhotonRuntime(): PhotonRuntime | null {
  if (channelInfo().mode !== "photon") return null;
  if (g.__caselensPhoton) return g.__caselensPhoton;

  const team = parseTeamNumbers(process.env["TEAM_NUMBERS"]);
  if (team.size === 0) {
    console.warn("photon: TEAM_NUMBERS is empty, so every sender will be turned away.");
  }
  const batchMs = Number(process.env["PHOTON_BATCH_MS"] ?? 5000);

  const state: ServerCaseState = {
    items: ITEMS,
    messages: CONVERSATION,
    pendingId: null,
    busy: false,
  };
  const channel = new PhotonChannel(
    {
      apiKey: process.env["PHOTON_API_KEY"]!,
      projectId: process.env["PHOTON_PROJECT_ID"]!,
      webhookSecret: process.env["PHOTON_WEBHOOK_SECRET"]!,
      ...(process.env["PHOTON_API_URL"] ? { baseUrl: process.env["PHOTON_API_URL"] } : {}),
    },
    (m) => {
      state.messages = [
        ...state.messages,
        { ...m, id: `s${state.messages.length + 1}-${Date.now().toString(36)}` },
      ];
    },
    fetch,
    {
      team,
      batchMs: Number.isFinite(batchMs) && batchMs >= 0 ? batchMs : 5000,
      reader: readAttachment,
    },
  );
  connectAgent(channel, gatewayLlm, {
    get: () => ({
      items: state.items,
      pendingId: state.pendingId,
      pendingFor: state.pendingFor ?? null,
      caseDeadline: cachedCaseDeadline(),
      resolved: Object.entries(g.__caselensPhoton?.decisions ?? {})
        .filter(([, d]) => d === "confirmed" || d === "dismissed")
        .map(([id]) => id),
    }),
    update: (patch) => Object.assign(state, patch),
  });
  g.__caselensPhoton = {
    channel,
    webhookSecret: process.env["PHOTON_WEBHOOK_SECRET"]!,
    state,
    seenWebhookIds: new Set(),
    decisions: {},
    sent: new Set(),
  };
  const pollMs = Number(process.env["PHOTON_POLL_MS"] ?? 0);
  if (Number.isFinite(pollMs) && pollMs >= 1000) {
    startPolling(
      {
        apiKey: process.env["PHOTON_API_KEY"]!,
        projectId: process.env["PHOTON_PROJECT_ID"]!,
        webhookSecret: process.env["PHOTON_WEBHOOK_SECRET"]!,
        ...(process.env["PHOTON_API_URL"] ? { baseUrl: process.env["PHOTON_API_URL"] } : {}),
      },
      pollMs,
      (event) => channel.handleInbound(event),
    );
    console.info(`photon: polling for new texts every ${pollMs} ms.`);
  }
  void loadCalendar(); // warm the calendar so "What's due?" has an answer
  startReminderLoop(g.__caselensPhoton);
  return g.__caselensPhoton;
}
