import assert from "assert";
import { eq } from "drizzle-orm";

import * as repo from "@/lib/logic/repo";
import { db } from "@/lib/db/connection";
import { tasks } from "@/lib/db/schema";
import type { CallEvents } from "@/lib/voice/call";
import type { CallMessage, SessionRequest, ThreepioCall, ThreepioClient } from "@/lib/voice/threepio";
import { buildDaySnapshot } from "@/lib/voice/planDay/snapshot";
import { DEFAULT_PLAN_MODEL, type Change, type extractPlan } from "@/lib/voice/planDay/extract";
import { OpenRouterError } from "@/lib/voice/openrouter";
import { debugLog, resetDebugLog } from "@/lib/debugLog";
import { NO_KEY_ERROR, type VoiceDeps, resetVoiceStore, setVoiceDeps, useVoiceStore } from "@/lib/stores/voiceStore";
import { useAppStore } from "@/lib/stores/appStore";
import { useTimeStore } from "@/lib/stores/timeStore";
import { DEFAULT_SCHEDULE } from "@/lib/logic/schedule";
import { resetDatabase } from "./mocks/db-connection";
import { insertTask } from "./helpers";

const TODAY = "2024-08-10";
const SAID: CallMessage[] = [
  { role: "assistant", text: "Morning! What's first?", at: "2024-08-10T15:00:00Z" },
  { role: "user", text: "Taxes today, and I'm dropping the banjo.", at: "2024-08-10T15:00:05Z" },
];

export async function run() {
  await testCallToPlanToApply();
  await testOneSessionAtATime();
  await testNoKeyFailsThenRetries();
  await testExtractionErrorKeepsTranscript();
  await testDroppedPlanRequestRetriesAtOnce();
  await testDroppedPlanRequestInBackgroundWaitsForForeground();
  await testDroppedTwiceSaysSo();
  await testCallFailingBeforeItStarts();
  await testNothingSaid();
  await testVoiceProviderDefaultsToLocal();
  await testKeychainErrorFails();
  await testFlakyPollingRecovers();
  await testPollingGivesUpWithTheError();
  await testSetupErrorIsShown();
  await testDiscardMidCall();
  await testResumeAfterCrashMidCall();
  await testResumeReopensReview();
  await testResumeDropsOtherDays();
  await testResumeWithoutCallId();
  await testHerPhraseHangsUp();
  await testInterruptedPhraseKeepsTalking();
  await testCallStartsWithoutTheCalendar();
  setVoiceDeps(null);
}

// ====== Fakes ======

interface Fakes {
  requests: SessionRequest[];
  events: CallEvents;
  hungUp: number;
  /** What GET /v1/calls/{id} answers, in turn; the last one repeats. */
  callReplies: ("live" | "ended")[];
  callsFetched: number;
  /** The transcript Threepio returns once the call has ended. */
  transcript: CallMessage[];
  apiKey: string | null;
  extracted: Parameters<typeof extractPlan>[0][];
  extractError: string | null;
  slept: number[];
  clock: number;
}

let fakes: Fakes;
let taxes: repo.Task;
let banjo: repo.Task;

async function setUp(overrides: Partial<VoiceDeps> = {}) {
  resetDatabase();
  resetVoiceStore();
  useTimeStore.setState({ currentDate: TODAY, isInitialized: true });
  useAppStore.setState({ isInitialized: true });
  taxes = await insertTask({ title: "Taxes", dueDate: "2024-08-08" });
  banjo = await insertTask({ title: "Learn the banjo" });
  await useAppStore.getState().refreshData();

  fakes = {
    requests: [],
    events: {},
    hungUp: 0,
    callReplies: ["live", "ended"],
    callsFetched: 0,
    transcript: SAID,
    apiKey: "sk-test",
    extracted: [],
    extractError: null,
    slept: [],
    clock: 0,
  };
  const threepio = {
    call: async (callId: string): Promise<ThreepioCall> => {
      const status = fakes.callReplies[Math.min(fakes.callsFetched++, fakes.callReplies.length - 1)];
      return {
        call_id: callId, status, app: "slate", started_at: "", ended_at: null, character: "elle",
        voice: null, messages: status === "ended" ? fakes.transcript : [], metadata: {}, cost_usd: null,
      };
    },
  } as unknown as ThreepioClient;

  setVoiceDeps({
    threepio: () => threepio,
    createCall: (_threepio, events) => {
      fakes.events = events;
      return {
        start: async (request) => {
          fakes.requests.push(request);
          events.onPhase?.("connecting");
        },
        hangUp: async () => {
          fakes.hungUp++;
          events.onPhase?.("ended");
        },
        setMuted: () => {},
      };
    },
    getApiKey: async () => fakes.apiKey,
    sleep: async (ms) => {
      fakes.slept.push(ms);
    },
    // Each reading of the clock is a second after the last
    now: () => (fakes.clock += 1000),
    extract: async (opts) => {
      fakes.extracted.push(opts);
      if (fakes.extractError) throw new Error(fakes.extractError);
      const changes: Change[] = [
        { kind: "plan_today", taskId: taxes.id, title: "Taxes", reason: "he said today" },
        { kind: "delete", taskId: banjo.id, title: "Learn the banjo", reason: "he's dropping it" },
      ];
      return { summary: "Taxes today.", changes, dropped: [], costUsd: 0.01 };
    },
    // Today's times: 9 AM, a dentist at 4
    dayShape: async () => ({
      now: 9 * 60,
      settings: DEFAULT_SCHEDULE,
      work: null,
      events: [{ title: "Dentist", start: 16 * 60, end: 17 * 60, allDay: false, busy: true }],
    }),
    ...overrides,
  });
}

/** A call that starts, gets its id and two lines, and is hung up. */
async function talk() {
  await useVoiceStore.getState().startCall("elle");
  fakes.events.onPhase?.("live");
  fakes.events.onCallId?.("c1");
  SAID.forEach((m, i) => fakes.events.onMessage?.(i, m));
  await useVoiceStore.getState().hangUp();
}

/** The store plans in the background after a call; wait for it to settle. */
async function settle(status: string) {
  for (let i = 0; i < 100; i++) {
    if (useVoiceStore.getState().session?.status === status) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  assert.fail(`never reached ${status}; at ${useVoiceStore.getState().session?.status}`);
}

const row = async () => {
  const id = useVoiceStore.getState().session?.id;
  assert(id, "a session is active");
  const r = await repo.getVoiceSession(id);
  assert(r);
  return r;
};

// ====== Tests ======

async function testCallToPlanToApply() {
  await setUp();
  await useVoiceStore.getState().startCall("elle");
  assert.strictEqual(useVoiceStore.getState().callPhase, "connecting");
  const started = await row();
  assert.strictEqual(started.status, "calling");
  assert.strictEqual(started.date, TODAY);

  const [request] = fakes.requests;
  assert.strictEqual(request.app, "slate");
  assert.strictEqual(request.character, "elle");
  assert.strictEqual(request.local_date, TODAY);
  assert.deepStrictEqual(request.metadata, { session_id: started.id });
  assert.match(request.instructions, /Taxes, overdue/);
  // She knows the day's times, and so does the plan afterwards (same snapshot)
  assert.match(request.instructions, /His day \(it's 9 AM now\):\n- 4 to 5 PM: Dentist/);

  fakes.events.onPhase?.("live");
  fakes.events.onCallId?.("c1");
  SAID.forEach((m, i) => fakes.events.onMessage?.(i, m));
  assert.strictEqual(useVoiceStore.getState().callPhase, "live");
  assert.deepStrictEqual(useVoiceStore.getState().messages, SAID);

  await useVoiceStore.getState().hangUp();
  await settle("proposed");
  assert.strictEqual(useVoiceStore.getState().callPhase, null);
  // Polled until Threepio said ended, then planned from the snapshot the call had
  assert.strictEqual(fakes.callsFetched, 2);
  const saved = await row();
  assert.strictEqual(saved.callId, "c1");
  assert.deepStrictEqual(saved.transcript, SAID);
  assert.strictEqual(fakes.extracted.length, 1);
  assert.deepStrictEqual(fakes.extracted[0].snapshot, saved.snapshot);
  assert.strictEqual(fakes.extracted[0].apiKey, "sk-test");
  assert.strictEqual(fakes.extracted[0].model, DEFAULT_PLAN_MODEL);
  const stored = saved.proposal as { model: string; stats: unknown };
  assert.strictEqual(stored.model, DEFAULT_PLAN_MODEL);
  // Hung up with the button; the fake clock ticks a second per reading
  assert.deepStrictEqual(stored.stats, { endedBy: "button", transcriptMs: 1000, planMs: 1000 });

  // He keeps "Taxes today" and turns off the delete
  const id = saved.id;
  const proposal = useVoiceStore.getState().session!.proposal!;
  const result = await useVoiceStore.getState().apply([proposal.changes[0]]);
  assert.strictEqual(result.applied.length, 1);
  assert.deepStrictEqual(result.declined.map((c) => c.kind), ["delete"]);
  assert.strictEqual(useVoiceStore.getState().session, null);
  const done = await repo.getVoiceSession(id);
  assert.strictEqual(done?.status, "applied");
  assert.deepStrictEqual(done?.applied, result);
  const get = (taskId: string) => db.select().from(tasks).where(eq(tasks.id, taskId)).get();
  assert.strictEqual((await get(taxes.id))?.scheduledFor, TODAY);
  assert.strictEqual((await get(banjo.id))?.status, "open");
  assert(useAppStore.getState().todayTasks.some((t) => t.id === taxes.id));
}

async function testOneSessionAtATime() {
  await setUp();
  await Promise.all([useVoiceStore.getState().startCall("elle"), useVoiceStore.getState().startCall("jarvis")]);
  await useVoiceStore.getState().startCall("jarvis");
  assert.strictEqual(fakes.requests.length, 1);
  assert.strictEqual(fakes.requests[0].character, "elle");
}

async function testNoKeyFailsThenRetries() {
  await setUp();
  fakes.apiKey = null;
  await talk();
  await settle("failed");
  const failed = await row();
  assert.strictEqual(failed.error, NO_KEY_ERROR);
  assert.deepStrictEqual(failed.transcript, SAID);
  assert.strictEqual(fakes.extracted.length, 0);

  fakes.apiKey = "sk-test";
  const fetched = fakes.callsFetched;
  await useVoiceStore.getState().retry();
  assert.strictEqual(useVoiceStore.getState().session?.status, "proposed");
  assert.strictEqual((await row()).error, null);
  // The transcript was already saved: not fetched again
  assert.strictEqual(fakes.callsFetched, fetched);
}

async function testExtractionErrorKeepsTranscript() {
  await setUp();
  fakes.extractError = "OpenRouter answered 502";
  await talk();
  await settle("failed");
  assert.strictEqual((await row()).error, "OpenRouter answered 502");
  assert.deepStrictEqual((await row()).transcript, SAID);

  fakes.extractError = null;
  await useVoiceStore.getState().retry();
  assert.strictEqual(useVoiceStore.getState().session?.status, "proposed");
}

/** An extract that throws each of `errors` in turn, then plans. */
function flakyExtract(errors: Error[]) {
  return async (opts: Parameters<typeof extractPlan>[0]) => {
    fakes.extracted.push(opts);
    const e = errors.shift();
    if (e) throw e;
    return { summary: "Taxes today.", changes: [], dropped: [], costUsd: null };
  };
}

const dropped = () => new OpenRouterError("Lost the connection to OpenRouter (Network request failed).", undefined, "network");

async function testDroppedPlanRequestRetriesAtOnce() {
  resetDebugLog();
  await setUp({ extract: flakyExtract([dropped()]) });
  await talk();
  await settle("proposed");
  assert.strictEqual(fakes.extracted.length, 2);
  assert(fakes.slept.includes(2000), "waited a moment before trying again");
  // The log says what happened, never what was said
  const log = debugLog.text();
  assert.match(log, /no answer \(network, app in foreground\)/);
  assert(!log.includes("banjo"));
}

async function testDroppedPlanRequestInBackgroundWaitsForForeground() {
  let active = false;
  let foreground!: () => void;
  const backInForeground = new Promise<void>((r) => (foreground = r));
  await setUp({ extract: flakyExtract([dropped()]), appActive: () => active, whenActive: () => backInForeground });
  await talk();
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1));
  // Paused by iOS: no second try, and no error, until he opens Slate
  assert.strictEqual(fakes.extracted.length, 1);
  assert.strictEqual(useVoiceStore.getState().session?.status, "planning");
  active = true;
  foreground();
  await settle("proposed");
  assert.strictEqual(fakes.extracted.length, 2);
}

async function testDroppedTwiceSaysSo() {
  await setUp({
    extract: flakyExtract([dropped(), new OpenRouterError("OpenRouter didn't answer within 90 seconds.", undefined, "timeout")]),
    appActive: () => false,
    whenActive: async () => {},
  });
  await talk();
  await settle("failed");
  assert.strictEqual(
    (await row()).error,
    "Tried twice. OpenRouter didn't answer within 90 seconds. The first try was while Slate was in the background, where iOS can pause it (phone locked)."
  );
  // An answer that's an error (a 502) isn't retried
  await setUp({ extract: flakyExtract([new OpenRouterError("Provider returned error", 502)]) });
  await talk();
  await settle("failed");
  assert.strictEqual(fakes.extracted.length, 1);
  assert.strictEqual((await row()).error, "Provider returned error");
}

async function testCallFailingBeforeItStarts() {
  await setUp();
  await useVoiceStore.getState().startCall("elle");
  fakes.events.onPhase?.("failed", "Can't reach Threepio. Is Tailscale on?");
  await settle("failed");
  assert.strictEqual((await row()).error, "Can't reach Threepio. Is Tailscale on?");
  assert.strictEqual(fakes.callsFetched, 0);

  // A failed session can be thrown away, and then a new call starts
  await useVoiceStore.getState().discard();
  await useVoiceStore.getState().startCall("elle");
  assert.strictEqual(fakes.requests.length, 2);
}

async function testNothingSaid() {
  await setUp();
  fakes.transcript = [SAID[0]]; // only her greeting
  await talk();
  await settle("failed");
  assert.match((await row()).error ?? "", /Nothing was said/);
  assert.strictEqual(fakes.extracted.length, 0);
}

async function testVoiceProviderDefaultsToLocal() {
  await setUp();
  await useVoiceStore.getState().startCall("elle");
  assert.strictEqual(fakes.requests[0].voice_provider, "pocket");
  await useVoiceStore.getState().discard();
  await useVoiceStore.getState().startCall("elle", "fish");
  assert.strictEqual(fakes.requests[1].voice_provider, "fish");
}

async function testKeychainErrorFails() {
  await setUp({
    getApiKey: async () => {
      throw new Error("keychain locked");
    },
  });
  await talk();
  // Reads as a missing key, with Try again and Discard, not a spinner that never ends
  await settle("failed");
  assert.strictEqual((await row()).error, NO_KEY_ERROR);
}

async function testFlakyPollingRecovers() {
  let calls = 0;
  await setUp({
    threepio: () =>
      ({
        call: async (callId: string) => {
          if (calls++ < 2) throw new Error("Can't reach Threepio. Is Tailscale on?");
          return { call_id: callId, status: "ended", messages: SAID };
        },
      }) as unknown as ThreepioClient,
  });
  await talk();
  await settle("proposed");
  assert.strictEqual(calls, 3);
}

async function testPollingGivesUpWithTheError() {
  await setUp({
    threepio: () =>
      ({
        call: async () => {
          throw new Error("Can't reach Threepio. Is Tailscale on?");
        },
      }) as unknown as ThreepioClient,
  });
  await talk();
  await settle("failed");
  assert.strictEqual((await row()).error, "Can't reach Threepio. Is Tailscale on?");
}

async function testSetupErrorIsShown() {
  await setUp({
    createCall: () => {
      throw new Error("no audio");
    },
  });
  await useVoiceStore.getState().startCall("elle");
  // The session exists (the row was made), so it's failed with Try again/Discard
  const state = useVoiceStore.getState();
  assert.strictEqual(state.callPhase, null);
  assert.strictEqual(state.session?.status, "failed");
  assert.strictEqual(state.session?.error, "no audio");
}

async function testDiscardMidCall() {
  await setUp();
  await useVoiceStore.getState().startCall("elle");
  fakes.events.onCallId?.("c1");
  const id = useVoiceStore.getState().session!.id;
  await useVoiceStore.getState().discard();
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(fakes.hungUp, 1);
  assert.strictEqual(useVoiceStore.getState().session, null);
  assert.strictEqual((await repo.getVoiceSession(id))?.status, "discarded");
  assert.strictEqual(fakes.callsFetched, 0);
  assert.strictEqual(fakes.extracted.length, 0);
}

async function testResumeAfterCrashMidCall() {
  await setUp();
  // The app died mid-call: the row says calling, with Threepio's id
  const s = await repo.createVoiceSession({ mode: "plan_day", date: TODAY, character: "elle", snapshot: await buildDaySnapshot(TODAY) });
  await repo.updateVoiceSession(s.id, { callId: "c9" });
  fakes.callReplies = ["live", "live", "live", "ended"];

  await useVoiceStore.getState().resume();
  assert.strictEqual(useVoiceStore.getState().session?.status, "proposed");
  assert.strictEqual(fakes.callsFetched, 4);
  assert.deepStrictEqual((await repo.getVoiceSession(s.id))?.transcript, SAID);
}

async function testResumeReopensReview() {
  await setUp();
  await talk();
  await settle("proposed");
  const id = useVoiceStore.getState().session!.id;

  resetVoiceStore(); // the app was killed during the review
  await useVoiceStore.getState().resume();
  const session = useVoiceStore.getState().session;
  assert.strictEqual(session?.id, id);
  assert.strictEqual(session?.status, "proposed");
  assert.strictEqual(session?.proposal?.changes.length, 2);
  assert.strictEqual(fakes.extracted.length, 1, "not planned again");
}

async function testResumeDropsOtherDays() {
  await setUp();
  const s = await repo.createVoiceSession({ mode: "plan_day", date: "2024-08-09", character: "elle", snapshot: {} });
  await repo.updateVoiceSession(s.id, { status: "proposed" });
  await useVoiceStore.getState().resume();
  assert.strictEqual(useVoiceStore.getState().session, null);
  assert.strictEqual((await repo.getVoiceSession(s.id))?.status, "discarded");
}

async function testResumeWithoutCallId() {
  await setUp();
  // Killed before Threepio said the call had started: nothing to fetch
  await repo.createVoiceSession({ mode: "plan_day", date: TODAY, character: "elle", snapshot: {} });
  await useVoiceStore.getState().resume();
  assert.strictEqual(useVoiceStore.getState().session?.status, "failed");
  assert.match(useVoiceStore.getState().session?.error ?? "", /ended before it started/);
}

async function testHerPhraseHangsUp() {
  await setUp();
  await useVoiceStore.getState().startCall("elle");
  fakes.events.onPhase?.("live");
  fakes.events.onCallId?.("c1");
  SAID.forEach((m, i) => fakes.events.onMessage?.(i, m));
  fakes.events.onMessage?.(2, { role: "assistant", text: "Want me to hang up?", at: "" });
  fakes.events.onMessage?.(3, { role: "user", text: "Yes please.", at: "" });
  assert.strictEqual(fakes.hungUp, 0);
  fakes.events.onMessage?.(4, { role: "assistant", text: "[warmly] Have a good one. Hanging up now.", at: "" });

  await settle("proposed");
  assert.strictEqual(fakes.hungUp, 1);
  // It waited for the phone to finish playing her line first
  assert.strictEqual(fakes.slept[0], 1200);
  assert.strictEqual(((await row()).proposal as { stats: { endedBy: string } }).stats.endedBy, "phrase");
}

async function testInterruptedPhraseKeepsTalking() {
  await setUp();
  await useVoiceStore.getState().startCall("elle");
  fakes.events.onPhase?.("live");
  fakes.events.onCallId?.("c1");
  // He cut her off mid-goodbye ("wait, one more thing"), and the user's own words never count
  fakes.events.onMessage?.(0, { role: "assistant", text: "Okay, hanging up now", at: "", interrupted: true });
  fakes.events.onMessage?.(1, { role: "user", text: "Hanging up now.", at: "" });
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(fakes.hungUp, 0);
  assert.strictEqual(useVoiceStore.getState().callPhase, "live");
}


async function testCallStartsWithoutTheCalendar() {
  await setUp({
    dayShape: async () => {
      throw new Error("no calendar");
    },
  });
  await useVoiceStore.getState().startCall("elle");
  assert.strictEqual(useVoiceStore.getState().startError, null);
  assert.strictEqual(fakes.requests.length, 1);
  assert.doesNotMatch(fakes.requests[0].instructions, /His day/);
}
