import type { VoiceInputController } from "@t3tools/client-runtime/voice-input";
import { VoiceSession } from "@t3tools/client-runtime/voice-session";
import { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } from "expo-audio";
import { useSyncExternalStore } from "react";

import { voiceCall } from "../../native/voiceCall";
import { voiceModeOpen } from "./voiceModeOpen";
import { reportVoiceModeSpan } from "../threads/activityLog";
import { playVoiceCue, readAloudPlayer, releaseReadAloudAudio } from "../threads/readAloudPlayback";
import { getDictationPreview } from "../voice-input/dictationPreview";

type Composer = {
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void> | void;
};

const composers = new Map<string, Composer>();
const composer = (): Composer | null =>
  state.threadId ? (composers.get(state.threadId) ?? null) : null;
let controller: VoiceInputController | null = null;

/** Each open thread's composer, which dictation writes into and sends from. */
export function registerVoiceModeComposer(threadId: string, next: Composer): () => void {
  composers.set(threadId, next);
  return () => {
    if (composers.get(threadId) === next) composers.delete(threadId);
  };
}

export function registerVoiceModeController(next: VoiceInputController): void {
  controller = next;
}

function heard() {
  const preview = getDictationPreview();
  return Boolean(preview?.draft.trim() || preview?.final.trim());
}

export const voiceSession = new VoiceSession({
  player: readAloudPlayer,
  autoListen: () => state.replyMode === "conversation",
  cue: playVoiceCue,
  onSpan: (span) => reportVoiceModeSpan({ ...span, threadId: state.threadId }),
  listen: async () => {
    const target = composer();
    if (!target) throw new Error("Open the thread to talk to it.");
    await target.start();
    const voice = controller?.currentState;
    if (voice && voice.phase !== "recording") {
      throw new Error(voice.error ?? "Dictation did not start.");
    }
  },
  send: () => composer()?.stop(),
  // Nothing was said: nothing to keep (cancel() would keep it as "saved, not sent").
  discard: () => controller?.cancelAndDelete(),
  heard,
});

type VoiceModeState = {
  readonly replyMode: "conversation" | "voice-out" | "silent";
  readonly on: boolean;
  readonly threadId: string | null;
  readonly error: string | null;
};

let state: VoiceModeState = {
  replyMode: "voice-out",
  on: false,
  threadId: null,
  error: null,
};
const listeners = new Set<() => void>();

function set(patch: Partial<VoiceModeState>) {
  state = { ...state, ...patch };
  voiceModeOpen.set(state.on);
  for (const listener of listeners) listener();
}

async function start(threadId: string) {
  if (state.on) return;
  set({ on: true, threadId, error: null });
  // The call's service may only use the microphone once it is granted.
  const permission = await getRecordingPermissionsAsync();
  if (!permission.granted && !(await requestRecordingPermissionsAsync()).granted) {
    set({ on: false, error: "Voice mode needs the microphone." });
    return;
  }
  if (!state.on) return;
  try {
    voiceCall.start();
  } catch (error) {
    set({ on: false, error: error instanceof Error ? error.message : String(error) });
    return;
  }
  voiceSession.start();
}

function stop() {
  if (!state.on) return;
  set({ on: false });
  // Talking when it was stopped: what was said is sent rather than lost (a
  // turn with nothing in it is dropped); the call stays up until the upload is done.
  const listening = voiceSession.getSnapshot().phase === "listening";
  const recording = listening && heard();
  if (listening && !recording) controller?.cancelAndDelete();
  voiceSession.stop();
  void Promise.resolve(recording ? composer()?.stop() : undefined)
    .catch(() => undefined)
    .then(() => {
      if (!state.on) voiceCall.stop();
    });
}

/** A reply that finished after voice mode came on is what the agent has to say. */
let replySeen: string | null = null;
export function voiceModeThreadChanged(
  threadId: string,
  reply: { readonly id: string; readonly text: string } | null,
  working: boolean,
) {
  if (!state.on || state.threadId !== threadId) {
    replySeen = reply?.id ?? null;
    return;
  }
  if (working || !reply || reply.id === replySeen) return;
  replySeen = reply.id;
  if (state.replyMode !== "silent") voiceSession.say({ key: reply.id, text: reply.text });
}

// The call's buttons, for the whole of voice mode (the call's volume stays
// where it was): up reads the last message again, down or an earbud tap
// talks, sends, or skips what is being said.
voiceSession.subscribe(() => {
  const phase = voiceSession.getSnapshot().phase;
  if (phase === "listening") releaseReadAloudAudio();
  voiceCall.setListening(phase !== "off");
});

voiceCall.onEvent((event) => {
  if (!state.on) return;
  if (event.type === "hangUp") stop();
  else if (event.type === "volume" && event.direction === "up") voiceSession.replay();
  else if (event.type === "volume" || event.type === "button") voiceSession.endTurn();
});

export const voiceMode = {
  setReplyMode: (replyMode: VoiceModeState["replyMode"]) => set({ replyMode }),
  /** Voice mode is on: a message sent now is tagged "voice mode" for the agent. */
  isOpen: () => state.on,
  start: (threadId: string) => void start(threadId),
  stop,
  /** The card's big button: talk, send, or talk over what is being said. */
  press: () => voiceSession.endTurn(),
  /** Throws the turn away; nothing is sent. */
  discard: () => voiceSession.discardTurn(),
};

export function useVoiceMode(): VoiceModeState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
  );
}

export function useVoiceSession() {
  return useSyncExternalStore(voiceSession.subscribe, voiceSession.getSnapshot);
}
