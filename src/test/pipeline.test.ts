import { describe, expect, it, vi } from "vitest";
import {
  handleMessage,
  hasConclusion,
  whatsChanged,
  whatsMissing,
  type AgentLlm,
  type PipelineState,
} from "@/lib/agent/pipeline";
import type { Attachment } from "@/lib/channel/types";
import { SAMPLE_ITEMS as ITEMS } from "@/lib/sample-case";

const NOW = new Date("2026-11-14T15:00:00");
const seed = (): PipelineState => ({ items: ITEMS, pendingId: null });

const note: Attachment = {
  id: "a1",
  kind: "audio",
  name: "Team voice note",
  url: "https://example.test/note",
  extractedText: "Signal came on right at the turn, about 0:55.",
};

function llm(over: Partial<AgentLlm> = {}): AgentLlm {
  return {
    describe: async () => ({
      description: "Dashcam: signal at the turn",
      lane: "events",
      start: 55,
      end: 60,
      confidence: 0.9,
    }),
    compare: async () => ({
      verdict: "conflict",
      relatedId: "dashcam-approach",
      reason:
        "The note says the signal came on at the turn, while the dashcam appears to show it on during the approach.",
      confidence: 0.8,
    }),
    ...over,
  };
}

async function send(
  state: PipelineState,
  text: string,
  model: AgentLlm,
  attachments: Attachment[] = [],
) {
  return handleMessage(state, { text, attachments }, model, NOW);
}

describe("message pipeline", () => {
  it("turns an attachment into a pending item and asks to file it", async () => {
    const r = await send(seed(), "", llm(), [note]);
    const item = r.state.items.find((i) => i.id === "item-a1");
    expect(item).toMatchObject({
      status: "pending",
      lane: "events",
      start: 55,
      end: 60,
      sourceLink: "https://example.test/note",
      sourceLabel: "Team voice note",
    });
    expect(r.state.pendingId).toBe("item-a1");
    const text = r.replies[0]?.text ?? "";
    expect(text).toMatch(/^Found: Dashcam: signal at the turn\. /);
    expect(text).toMatch(/Reply CONFIRM or DISMISS\.$/);
  });

  it("cross-checks when it proposes: a possible conflict cites both sources, nothing is filed yet", async () => {
    const asked = await send(seed(), "", llm(), [note]);
    const text = asked.replies[0]?.text ?? "";
    expect(text).toContain("Possible conflict");
    expect(text).toContain("Team voice note");
    expect(text).toContain("Dashcam (public video");
    expect(asked.state.items.find((i) => i.id === "item-a1")).toMatchObject({
      status: "pending",
      flag: "conflict",
      relatedId: "dashcam-approach",
    });
  });

  it("CONFIRM adds it to the case record with the flag it was proposed with", async () => {
    const asked = await send(seed(), "", llm(), [note]);
    for (const word of ["CONFIRM", "confirm", "Confirm.", "Y"]) {
      const r = await send(asked.state, word, llm());
      const item = r.state.items.find((i) => i.id === "item-a1");
      expect(item).toMatchObject({
        status: "filed",
        flag: "conflict",
        relatedId: "dashcam-approach",
      });
      expect(item?.filedAt).toBeTruthy();
      expect(r.state.pendingId).toBeNull();
      expect(r.replies[0]?.text).toBe("Added to the case record.");
    }
  });

  it("DISMISS drops it, in any case", async () => {
    const asked = await send(seed(), "", llm(), [note]);
    for (const word of ["DISMISS", "dismiss", "Dismiss!", "N"]) {
      const r = await send(asked.state, word, llm());
      expect(r.state.items).toEqual(ITEMS);
      expect(r.replies[0]?.text).toBe("Dismissed.");
    }
  });

  it("files an agreeing item neutrally and cites the source it lines up with", async () => {
    const agrees = llm({
      compare: async () => ({
        verdict: "agrees",
        relatedId: "dashcam-approach",
        reason: "Both appear to show the signal lit.",
        confidence: 0.9,
      }),
    });
    const r = await send(seed(), "", agrees, [note]);
    expect(r.state.items.find((i) => i.id === "item-a1")).toMatchObject({
      flag: "agrees",
      relatedId: "dashcam-approach",
    });
    expect(r.replies[0]?.text).toContain("consistent with Dashcam");
  });

  it("flags a gap without needing a related item", async () => {
    const gap = llm({
      compare: async () => ({
        verdict: "missing",
        relatedId: null,
        reason: "The note refers to a dispatch call that is not in the record.",
        confidence: 0.8,
      }),
    });
    const r = await send(seed(), "", gap, [note]);
    expect(r.state.items.find((i) => i.id === "item-a1")?.flag).toBe("missing");
    expect(r.replies[0]?.text).toContain("Possible gap");
  });

  it("says it can't tell on low confidence and files nothing", async () => {
    const model = llm({
      describe: async () => ({
        description: "Something",
        lane: "events",
        start: 10,
        end: 20,
        confidence: 0.3,
      }),
    });
    const r = await send(seed(), "", model, [note]);
    expect(r.replies[0]?.text).toContain("can't tell");
    expect(r.state.items).toEqual(ITEMS);
    expect(r.state.pendingId).toBeNull();
  });

  it("says it can't tell when no time or lane can be placed", async () => {
    const noTime = llm({
      describe: async () => ({
        description: "A photo",
        lane: "events",
        start: null,
        end: null,
        confidence: 0.9,
      }),
    });
    expect((await send(seed(), "", noTime, [note])).replies[0]?.text).toContain("can't tell");
    const badLane = llm({
      describe: async () => ({
        description: "A photo",
        lane: "nonsense",
        start: 5,
        end: 9,
        confidence: 0.9,
      }),
    });
    expect((await send(seed(), "", badLane, [note])).replies[0]?.text).toContain("can't tell");
  });

  it("does not flag when the comparison is unsure, and says so", async () => {
    const unsure = llm({
      compare: async () => ({
        verdict: "conflict",
        relatedId: "dashcam-approach",
        reason: "Maybe.",
        confidence: 0.2,
      }),
    });
    const r = await send(seed(), "", unsure, [note]);
    expect(r.state.items.find((i) => i.id === "item-a1")).toMatchObject({
      status: "pending",
      flag: "agrees",
    });
    expect(r.replies[0]?.text).toContain("can't tell");
    const filed = await send(r.state, "yes", unsure);
    expect(filed.state.items.find((i) => i.id === "item-a1")?.status).toBe("filed");
  });

  it("ignores a related id that is not on the timeline", async () => {
    const made = llm({
      compare: async () => ({
        verdict: "conflict",
        relatedId: "made-up",
        reason: "x",
        confidence: 0.9,
      }),
    });
    const r = await send(seed(), "", made, [note]);
    expect(r.state.items.find((i) => i.id === "item-a1")?.flag).toBe("agrees");
    expect(r.replies[0]?.text).toContain("can't tell");
  });

  it("replaces model wording that states a legal conclusion", async () => {
    const bad = llm({
      compare: async () => ({
        verdict: "conflict",
        relatedId: "dashcam-approach",
        reason: "The officer lied and the stop was illegal.",
        confidence: 0.9,
      }),
    });
    const r = await send(seed(), "", bad, [note]);
    const text = r.replies[0]?.text ?? "";
    expect(text).not.toMatch(/lied|illegal/i);
    expect(text).toContain("Possible conflict");
  });

  it("falls back to the attachment name when the model's label states a conclusion", async () => {
    const bad = llm({
      describe: async () => ({
        description: "Proof the officer is guilty",
        lane: "events",
        start: 5,
        end: 9,
        confidence: 0.9,
      }),
    });
    const r = await send(seed(), "", bad, [note]);
    expect(r.replies[0]?.text).toContain("Found: Team voice note.");
  });

  it("reports a model failure in plain words and files nothing", async () => {
    const down = llm({
      describe: async () => {
        throw new Error("The analysis service is not set up yet.");
      },
    });
    const r = await send(seed(), "", down, [note]);
    expect(r.replies[0]?.text).toContain("not set up yet");
    expect(r.state.items).toEqual(ITEMS);
  });

  it("still proposes if the comparison fails, but says it will not be flagged", async () => {
    const down = llm({
      compare: async () => {
        throw new Error("The analysis service is busy.");
      },
    });
    const r = await send(seed(), "", down, [note]);
    expect(r.state.items.find((i) => i.id === "item-a1")?.status).toBe("pending");
    expect(r.replies[0]?.text).toContain("won't be flagged");
    expect(r.replies[0]?.text).toMatch(/Reply CONFIRM or DISMISS\.$/);
  });

  it("drops an unconfirmed item on N and when a new attachment arrives", async () => {
    const asked = await send(seed(), "", llm(), [note]);
    const skipped = await send(asked.state, "N", llm());
    expect(skipped.state.items).toEqual(ITEMS);
    const again = await send(asked.state, "", llm(), [{ ...note, id: "a2" }]);
    expect(again.state.items.map((i) => i.id)).not.toContain("item-a1");
    expect(again.state.pendingId).toBe("item-a2");
  });

  it("handles CONFIRM and DISMISS with nothing pending", async () => {
    expect((await send(seed(), "confirm", llm())).replies[0]?.text).toContain("nothing waiting");
    expect((await send(seed(), "DISMISS", llm())).replies[0]?.text).toContain("nothing waiting");
  });

  it("passes on why a file could not be read, and files nothing", async () => {
    const r = await send(seed(), "", llm(), [
      { id: "a4", kind: "audio", name: "Voice", readError: "I can't transcribe voice notes yet." },
    ]);
    expect(r.replies[0]?.text).toContain("I can't transcribe voice notes yet.");
    expect(r.replies[0]?.text).toContain("Nothing was added");
    expect(r.state.pendingId).toBeNull();
  });

  it("can't read an attachment that has no text yet", async () => {
    const r = await send(seed(), "", llm(), [{ id: "a3", kind: "image", name: "IMG_1.jpg" }]);
    expect(r.replies[0]?.text).toContain("can't read");
    expect(r.state.pendingId).toBeNull();
  });

  it("answers What's missing? from the filed items", async () => {
    const r = await send(seed(), "What's missing?", llm());
    expect(r.replies[0]?.text).toMatch(/^Possible gaps:/);
    expect(r.replies[0]?.text).toContain("No dispatch audio");
    expect(whatsMissing([])).toContain("nothing filed in Bodycam");
  });

  it("understands curly apostrophes, as typed on a phone", async () => {
    const r = await send(seed(), "What\u2019s missing", llm());
    expect(r.replies[0]?.text).toMatch(/^Possible gaps:/);
    const c = await send(seed(), "What\u2019s changed since yesterday?", llm());
    expect(c.replies[0]?.text).toBe("Nothing new has been filed since yesterday.");
  });

  it("answers What changed since yesterday? using filing times", async () => {
    expect(whatsChanged(ITEMS, NOW)).toBe("Nothing new has been filed since yesterday.");
    const asked = await send(seed(), "", llm(), [note]);
    const filed = await send(asked.state, "confirm", llm());
    const r = await send(filed.state, "what changed since yesterday?", llm());
    expect(r.replies[0]?.text).toContain("1 item was filed");
    expect(r.replies[0]?.text).toContain("possible conflict");
    const old = filed.state.items.map((i) =>
      i.id === "item-a1" ? { ...i, filedAt: "2026-11-10T09:00:00" } : i,
    );
    expect(whatsChanged(old, NOW)).toBe("Nothing new has been filed since yesterday.");
  });

  it("only files one attachment at a time and says so", async () => {
    const r = await send(seed(), "", llm(), [note, { ...note, id: "a9" }]);
    expect(r.replies[0]?.text).toContain("only looked at the first");
  });

  it("flags conclusion wording", () => {
    expect(hasConclusion("This proves the stop was unlawful")).toBe(true);
    expect(hasConclusion("The signal appears to be on at about 0:45.")).toBe(false);
  });
});

describe("text notes as evidence", () => {
  const text = "Dashcam shows the left signal coming on at 0:55";

  it("treats a longer statement as a note and proposes filing it", async () => {
    let seen = "";
    const model = llm({
      describe: async (i) => {
        seen = `${i.attachmentName} | ${i.extractedText} | ${i.caption}`;
        return {
          description: "Dashcam: signal at 0:55",
          lane: "dashcam",
          start: 55,
          end: 60,
          confidence: 0.9,
        };
      },
    });
    const r = await send(seed(), text, model);
    expect(seen).toBe(`Text note from the case team | ${text} | `);
    expect(r.replies[0]?.text).toMatch(/^Found: Dashcam: signal at 0:55\. /);
    expect(r.replies[0]?.text).toMatch(/Reply CONFIRM or DISMISS\.$/);
    const item = r.state.items.find((i) => i.id === r.state.pendingId);
    expect(item).toMatchObject({
      status: "pending",
      sourceLabel: "Text note from the case team",
      sourceLink: null,
    });
    expect(item?.extractedText).toBe(text);
  });

  it("compares the note with the rest of the case when it is proposed, and files it on CONFIRM", async () => {
    const asked = await send(seed(), text, llm());
    expect(asked.replies[0]?.text).toContain("Text note from the case team");
    const r = await send(asked.state, "CONFIRM", llm());
    expect(
      r.state.items.find((i) => i.sourceLabel === "Text note from the case team"),
    ).toMatchObject({
      status: "filed",
      flag: "conflict",
    });
    expect(r.replies[0]?.text).toBe("Added to the case record.");
  });

  it("answers a greeting with the help text, not a case-file lookup", async () => {
    const ask = vi.fn(async () => "should not be called");
    for (const t of ["Hi", "hello", "Thanks!", "test"]) {
      const r = await send(seed(), t, llm({ ask }));
      expect(r.replies[0]?.text).toContain("Send me evidence");
    }
    expect(ask).not.toHaveBeenCalled();
  });

  it("does not treat short texts or questions as notes", async () => {
    let calls = 0;
    const model = llm({
      describe: async () => {
        calls += 1;
        throw new Error("should not be called");
      },
    });
    for (const t of ["hello", "ok thanks", "Is the dashcam clip filed yet?"]) {
      const r = await send(seed(), t, model);
      expect(r.replies[0]?.text).toContain("Send me evidence");
    }
    expect(calls).toBe(0);
  });

  it("says it can't tell for a note with no time and files nothing", async () => {
    const vague = llm({
      describe: async () => ({
        description: "A note",
        lane: "events",
        start: null,
        end: null,
        confidence: 0.9,
      }),
    });
    const r = await send(seed(), "I think we should look at this again soon", vague);
    expect(r.replies[0]?.text).toContain("can't tell");
    expect(r.state.items).toEqual(ITEMS);
  });

  it("reminds about a pending item on a short reply, but a new note replaces it", async () => {
    const asked = await send(seed(), text, llm());
    expect((await send(asked.state, "maybe", llm())).replies[0]?.text).toContain("still waiting");
    const again = await send(asked.state, "Bodycam shows the officer walking up at 1:10", llm());
    expect(again.state.items.filter((i) => i.status === "pending")).toHaveLength(1);
    expect(again.state.pendingId).not.toBe(asked.state.pendingId);
  });
});

describe("more than one person", () => {
  const text = "Dashcam shows the left signal coming on at 0:55";
  const from = (conversationId: string, t: string) => ({
    text: t,
    attachments: [],
    conversationId,
  });

  async function proposeAs(who: string) {
    return handleMessage(seed(), from(who, text), llm(), NOW);
  }

  it("only the person who was asked can confirm, and the other is told why", async () => {
    const asked = await proposeAs("A");
    expect(asked.state.pendingFor).toBe("A");
    const b = await handleMessage(asked.state, from("B", "Y"), llm(), NOW);
    expect(b.replies[0]?.text).toContain("someone else's reply");
    expect(b.state.items.find((i) => i.id === asked.state.pendingId)?.status).toBe("pending");
    const a = await handleMessage(b.state, from("A", "Y"), llm(), NOW);
    expect(a.state.items.find((i) => i.id === asked.state.pendingId)?.status).toBe("filed");
    expect(a.state.pendingFor).toBeNull();
  });

  it("only the person who was asked can skip it", async () => {
    const asked = await proposeAs("A");
    const b = await handleMessage(asked.state, from("B", "N"), llm(), NOW);
    expect(b.state.pendingId).toBe(asked.state.pendingId);
    const a = await handleMessage(b.state, from("A", "N"), llm(), NOW);
    expect(a.state.pendingId).toBeNull();
  });

  it("someone else's proposal is not nagged about, and their Y with nothing pending says so", async () => {
    const asked = await proposeAs("A");
    const r = await handleMessage(asked.state, from("B", "maybe"), llm(), NOW);
    expect(r.replies[0]?.text).toContain("Send me evidence");
    const none = await handleMessage(seed(), from("B", "Y"), llm(), NOW);
    expect(none.replies[0]?.text).toContain("nothing waiting");
  });

  it("a new proposal from another person replaces the pending one and takes it over", async () => {
    const a = await proposeAs("A");
    const b = await handleMessage(
      a.state,
      from("B", "Bodycam shows the officer walking up at 1:10"),
      llm(),
      NOW,
    );
    expect(b.state.pendingFor).toBe("B");
    expect(b.state.items.filter((i) => i.status === "pending")).toHaveLength(1);
    const lateA = await handleMessage(b.state, from("A", "Y"), llm(), NOW);
    expect(lateA.replies[0]?.text).toContain("someone else's reply");
  });
});
