import * as repo from "@/lib/logic/repo";

import { type ApplyResult, applyChanges } from "@/lib/voice/planDay/apply";
import { type CallEvents, VoiceCall } from "@/lib/voice/call";
import { type CallMessage, type SessionRequest, type ThreepioClient, ThreepioError, type VoiceProvider, threepioClient } from "@/lib/voice/threepio";
import { type Change, type Proposal, extractPlan } from "@/lib/voice/planDay/extract";
import { GREETING_PROMPT, buildInstructions, endsCall } from "@/lib/voice/planDay/instructions";
import { type DayShape, type DaySnapshot, buildDaySnapshot } from "@/lib/voice/planDay/snapshot";
import { minutesOnDay, workBlock } from "@/lib/logic/schedule";

import { AppState } from "react-native";
import { OpenRouterError } from "@/lib/voice/openrouter";
import { create } from "zustand";
import { debugLog } from "@/lib/debugLog";
import { getOpenRouterKey } from "@/lib/voice/secrets";
import { useCalendarStore } from "./calendarStore";
import { useSettingsStore } from "./settings";
import { useTimeStore } from "./timeStore";

// One plan-the-day voice session at a time (docs/voice.md, step 4): call → transcript →
// plan → review → apply. Every step is written to voice_sessions before the next one
// starts, so a crash or a killed app picks up where it left off (resume() on launch).

export type VoiceStatus = repo.VoiceSession["status"];
export type CallPhase = "connecting" | "live";

/** How a call ended: her hang-up phrase, the Hang up button, or a dropped connection. */
export type EndedBy = "phrase" | "button" | "dropped";

export type StoredProposal = Proposal & {
  costUsd: number | null;
  model: string;
  /** For tuning: how the call ended, how long Threepio took to hand over the transcript
   * (null when it was already saved, as on a retry), and how long the plan took. */
  stats: { endedBy: EndedBy | null; transcriptMs: number | null; planMs: number };
};
/** What Apply did: ApplyResult, plus the changes he turned off (for tuning). */
export type StoredApplied = ApplyResult & { declined: Change[] };

export interface ActiveSession {
  id: string;
  date: string;
  status: VoiceStatus;
  character: string | null;
  callId: string | null;
  error: string | null;
  snapshot: DaySnapshot;
  transcript: CallMessage[] | null;
  proposal: StoredProposal | null;
  applied: StoredApplied | null;
}

export interface CallHandle {
  start(request: SessionRequest): Promise<void>;
  hangUp(): Promise<void>;
  setMuted(muted: boolean): void;
}

/** The outside world, swappable for tests: Threepio, the call, the key, the LLM, the clock. */
export interface VoiceDeps {
  threepio: () => ThreepioClient;
  createCall: (threepio: ThreepioClient, events: CallEvents) => CallHandle;
  getApiKey: () => Promise<string | null>;
  extract: typeof extractPlan;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Today's times for the call: now, the work block, calendar events. */
  dayShape: (date: string) => Promise<DayShape>;
  /** Whether Slate is in the foreground. */
  appActive: () => boolean;
  /** Resolves when Slate is next in the foreground (at once if it is). */
  whenActive: () => Promise<void>;
}

function whenAppActive(): Promise<void> {
  if (AppState.currentState === "active") return Promise.resolve();
  return new Promise((resolve) => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      sub.remove();
      resolve();
    });
  });
}

async function readDayShape(date: string): Promise<DayShape> {
  // Today's events are usually loaded already (Today's open, each foreground)
  if (useCalendarStore.getState().eventsDate !== date) await useCalendarStore.getState().refresh();
  const { events, eventsDate } = useCalendarStore.getState();
  const { schedule, workDayOff } = useSettingsStore.getState();
  return {
    now: minutesOnDay(new Date(), date),
    settings: schedule,
    work: workBlock(date, schedule, workDayOff === date),
    events: eventsDate === date ? events : [],
  };
}

const defaultDeps: VoiceDeps = {
  threepio: () => threepioClient(useSettingsStore.getState().threepioUrl),
  createCall: (threepio, events) => new VoiceCall(threepio, events),
  getApiKey: getOpenRouterKey,
  extract: extractPlan,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  dayShape: readDayShape,
  appActive: () => AppState.currentState === "active",
  whenActive: whenAppActive,
};

let deps = defaultDeps;
export function setVoiceDeps(overrides: Partial<VoiceDeps> | null) {
  deps = overrides ? { ...defaultDeps, ...overrides } : defaultDeps;
}

// Threepio marks a call ended a moment after hang-up. After a crash it can take longer
// (it has to notice the connection is gone), so resume waits longer.
const TRANSCRIPT_POLLS = 15;
const RESUME_TRANSCRIPT_POLLS = 60;
const POLL_MS = 1000;
// After her "Hanging up now.": the line arrives once she's done, but the phone may still
// be playing the end of it
const PHRASE_HANG_UP_DELAY_MS = 1200;

// A plan request that got no answer (dropped connection, timeout) is tried once more: at
// once in the foreground, or when he next opens Slate if iOS paused it (phone locked).
const PLAN_RETRY_DELAY_MS = 2000;
const BACKGROUND_NOTE =
  " The first try was while Slate was in the background, where iOS can pause it (phone locked).";

export const NO_KEY_ERROR = "Add your OpenRouter key in Settings → Voice to make a plan.";

interface VoiceState {
  session: ActiveSession | null;
  /** While the call is up; null otherwise. */
  callPhase: CallPhase | null;
  /** Live transcript, by Threepio's line index. */
  messages: CallMessage[];
  muted: boolean;
  /** Why a call couldn't even be set up (no session exists to carry the error); null otherwise. */
  startError: string | null;

  /** Starts a call, unless a session is already under way (then it's kept, not replaced). */
  startCall: (character: string, provider?: VoiceProvider) => Promise<void>;
  /** Clears `startError`. */
  dismissStartError: () => void;
  hangUp: () => Promise<void>;
  setMuted: (muted: boolean) => void;
  /** After a failure: plan again from the saved transcript (or fetch it first). */
  retry: () => Promise<void>;
  apply: (kept: Change[]) => Promise<StoredApplied>;
  discard: () => Promise<void>;
  /** On launch: pick up an unfinished session. */
  resume: () => Promise<void>;
}

let call: CallHandle | null = null;
let starting = false;
// One transcript-and-plan run at a time
let planning: Promise<void> | null = null;
// Stats for the current session's proposal (see StoredProposal)
let endedBy: EndedBy | null = null;
let transcriptMs: number | null = null;

export const useVoiceStore = create<VoiceState>((set, get) => {
  const save = async (changes: Partial<Omit<ActiveSession, "id">>) => {
    const id = get().session?.id;
    if (!id) return;
    await repo.updateVoiceSession(id, changes);
    // The session may have been discarded meanwhile
    set((s) => (s.session?.id === id ? { session: { ...s.session, ...changes } } : {}));
  };

  const fail = (error: string) => {
    debugLog.error("[voice] failed:", error);
    return save({ status: "failed", error });
  };

  /** Fetch the saved transcript (if needed), then plan. Safe to call twice. */
  const finish = (polls: number) => {
    planning ??= (async () => {
      try {
        transcriptMs = null;
        if (!get().session?.transcript) {
          const started = deps.now();
          const transcript = await fetchTranscript(polls);
          if (!transcript) return;
          transcriptMs = deps.now() - started;
          note(`transcript fetched: ${transcript.length} lines in ${transcriptMs}ms`);
          await save({ status: "ended", transcript, error: null });
        }
        await plan();
      } catch (e) {
        // Whatever broke (the database, the Keychain, a fetch), the session must land in
        // "failed" with Try again and Discard, never sit on "planning" with a spinner.
        await fail(errorText(e)).catch(() => {});
      } finally {
        planning = null;
      }
    })();
    return planning;
  };

  const fetchTranscript = async (polls: number): Promise<CallMessage[] | null> => {
    const callId = get().session?.callId;
    if (!callId) {
      await fail("The call ended before it started.");
      return null;
    }
    const threepio = deps.threepio();
    // A blip (the phone changing networks, Threepio restarting) shouldn't lose the call:
    // keep polling, and only give up with the last error when it never recovers.
    let lastError: unknown = null;
    for (let i = 0; i < polls; i++) {
      try {
        const c = await threepio.call(callId);
        if (c.status === "ended") return c.messages;
        lastError = null;
      } catch (e) {
        // A 404 won't get better
        if (e instanceof ThreepioError && e.status === 404) {
          await fail("Threepio no longer has that call.");
          return null;
        }
        lastError = e;
      }
      await deps.sleep(POLL_MS);
    }
    await fail(lastError ? errorText(lastError) : "Threepio hasn't finished the call yet. Try again in a minute.");
    return null;
  };

  const plan = async () => {
    const session = get().session;
    if (!session?.transcript) return;
    await save({ status: "planning", error: null });
    if (!session.transcript.some((m) => m.role === "user" && m.text.trim())) {
      await fail("Nothing was said on the call, so there's nothing to plan.");
      return;
    }
    const apiKey = await deps.getApiKey().catch(() => null);
    if (!apiKey) {
      await fail(NO_KEY_ERROR);
      return;
    }
    const model = useSettingsStore.getState().planModel;
    const transcript = session.transcript;
    const extract = () => deps.extract({ snapshot: session.snapshot, transcript, apiKey, model });
    const started = deps.now();
    note(`planning with ${model} (app ${deps.appActive() ? "in foreground" : "in background"})`);
    let result: Awaited<ReturnType<typeof extract>>;
    try {
      result = await extract();
    } catch (e) {
      if (!(e instanceof OpenRouterError && e.retryable)) {
        await fail(errorText(e));
        return;
      }
      const inBackground = !deps.appActive();
      debugLog.warn(`[voice] plan request got no answer (${e.kind}, app ${inBackground ? "in background" : "in foreground"}):`, e.message);
      if (inBackground) {
        await deps.whenActive();
        note("back in the foreground: trying the plan again");
      } else {
        await deps.sleep(PLAN_RETRY_DELAY_MS);
        note("trying the plan again");
      }
      // Discarded while waiting
      if (get().session?.id !== session.id) return;
      try {
        result = await extract();
      } catch (e2) {
        await fail(`Tried twice. ${errorText(e2)}${inBackground ? BACKGROUND_NOTE : ""}`);
        return;
      }
    }
    const stats = { endedBy, transcriptMs, planMs: deps.now() - started };
    note(`plan ready: ${result.changes.length} changes in ${Math.round(stats.planMs / 1000)}s`);
    await save({ status: "proposed", proposal: { ...result, model, stats } });
  };

  return {
    session: null,
    callPhase: null,
    messages: [],
    muted: false,
    startError: null,

    startCall: async (character, provider = "pocket") => {
      if (get().session || call || starting) return;
      starting = true;
      set({ startError: null });
      const date = useTimeStore.getState().getCurrentDate();
      let snapshot: DaySnapshot;
      let row: repo.VoiceSession;
      try {
        // Without the calendar the call still works, just without times
        const shape = await deps.dayShape(date).catch((e) => {
          console.warn("Voice: couldn't read today's schedule", e);
          return undefined;
        });
        snapshot = await buildDaySnapshot(date, shape);
        row = await repo.createVoiceSession({ mode: "plan_day", date, character, snapshot });
      } catch (e) {
        // No session to hold the error, so the call screen shows this one
        set({ startError: errorText(e) });
        return;
      } finally {
        starting = false;
      }
      set({
        session: { ...toActive(row), snapshot },
        callPhase: "connecting",
        messages: [],
        muted: false,
      });
      endedBy = null;

      let handle: CallHandle | undefined;
      const onEvents: CallEvents = {
        onPhase: (phase, error) => {
          if (get().session?.id !== row.id) return; // discarded
          if (phase === "connecting" || phase === "live") {
            set({ callPhase: phase });
            return;
          }
          if (call === handle) call = null;
          endedBy ??= "dropped";
          note(`call ${phase} (ended by ${endedBy}${error ? `: ${error}` : ""})`);
          set({ callPhase: null });
          // A dropped call with an id still has a transcript at Threepio worth planning from
          if (phase === "failed" && !get().session?.callId) {
            void fail(error ?? "The call failed.").catch(logVoiceError);
            return;
          }
          void save({ status: "ended" })
            .then(() => finish(TRANSCRIPT_POLLS))
            .catch(logVoiceError);
        },
        onCallId: (callId) => void save({ callId }).catch(logVoiceError),
        onMessage: (index, message) => {
          set((s) => {
            const messages = [...s.messages];
            messages[index] = message;
            return { messages };
          });
          // Her hang-up phrase: let the phone finish playing it, then end the call
          if (endsCall(message) && !endedBy) {
            endedBy = "phrase";
            void deps.sleep(PHRASE_HANG_UP_DELAY_MS).then(() => (call === handle ? handle.hangUp() : undefined)).catch(logVoiceError);
          }
        },
      };
      try {
        handle = deps.createCall(deps.threepio(), onEvents);
        call = handle;
        note(`call starting with ${character} (${provider})`);
        await handle.start({
          instructions: buildInstructions(snapshot),
          character,
          voice_provider: provider,
          greeting: { prompt: GREETING_PROMPT },
          local_date: date,
          app: "slate",
          metadata: { session_id: row.id },
        });
      } catch (e) {
        // VoiceCall.start reports its own failures through onPhase; this is anything else
        if (call === handle) call = null;
        set({ callPhase: null });
        await fail(errorText(e)).catch(logVoiceError);
      }
    },

    dismissStartError: () => set({ startError: null }),

    hangUp: async () => {
      if (call) endedBy ??= "button";
      await call?.hangUp().catch(logVoiceError);
    },

    setMuted: (muted) => {
      call?.setMuted(muted);
      set({ muted });
    },

    retry: async () => {
      const session = get().session;
      if (session?.status !== "failed") return;
      note("Try again pressed");
      await finish(TRANSCRIPT_POLLS);
    },

    apply: async (kept) => {
      const session = get().session;
      if (session?.status !== "proposed" || !session.proposal) throw new Error("There's no plan to apply.");
      const result = await applyChanges(kept);
      const applied: StoredApplied = { ...result, declined: session.proposal.changes.filter((c) => !kept.includes(c)) };
      await save({ status: "applied", applied });
      set({ session: null });
      return applied;
    },

    discard: async () => {
      const session = get().session;
      if (!session) return;
      // Forget it first, so hanging up doesn't go on to plan
      set({ session: null, callPhase: null, messages: [], startError: null });
      const ending = call;
      call = null;
      await ending?.hangUp().catch(logVoiceError);
      await repo.updateVoiceSession(session.id, { status: "discarded" });
    },

    resume: async () => {
      if (get().session) return;
      const row = await repo.getUnfinishedVoiceSession();
      if (!row) return;
      // A plan for another day would put things on the wrong today
      if (row.date !== useTimeStore.getState().getCurrentDate()) {
        await repo.updateVoiceSession(row.id, { status: "discarded", error: row.error ?? "left over from another day" });
        return;
      }
      set({ session: toActive(row), messages: (row.transcript as CallMessage[] | null) ?? [] });
      // Killed mid-call, or between the call and the plan
      if (row.status === "calling" || row.status === "ended" || row.status === "planning") {
        await finish(RESUME_TRANSCRIPT_POLLS);
      }
      // proposed: the review reopens; failed: Try again is offered
    },
  };
});

function errorText(e: unknown): string {
  return e instanceof Error && e.message ? e.message : String(e);
}

/** A step worth seeing in the debug log; never the words said on the call. */
function note(text: string) {
  debugLog.note(`[voice] ${text}`);
}

function logVoiceError(e: unknown) {
  console.error("[voice]", e);
}

function toActive(row: repo.VoiceSession): ActiveSession {
  return {
    id: row.id,
    date: row.date,
    status: row.status,
    character: row.character,
    callId: row.callId,
    error: row.error,
    snapshot: row.snapshot as DaySnapshot,
    transcript: (row.transcript as CallMessage[] | null) ?? null,
    proposal: (row.proposal as StoredProposal | null) ?? null,
    applied: (row.applied as StoredApplied | null) ?? null,
  };
}

/** For tests: forget the in-memory session (the database is untouched). */
export function resetVoiceStore() {
  call = null;
  endedBy = null;
  transcriptMs = null;
  starting = false;
  planning = null;
  useVoiceStore.setState({ session: null, callPhase: null, messages: [], muted: false, startError: null });
}
