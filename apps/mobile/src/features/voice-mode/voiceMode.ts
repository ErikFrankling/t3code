import type { VoiceInputController } from "@t3tools/client-runtime/voice-input";
import { VoiceSession } from "@t3tools/client-runtime/voice-session";
import { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } from "expo-audio";
import { File, Paths } from "expo-file-system";
import { useSyncExternalStore } from "react";

import { voiceCall } from "../../native/voiceCall";
import { voiceModeOpen } from "./voiceModeOpen";
import { reportVoiceModeSpan } from "../threads/activityLog";
import { playVoiceCue, readAloudPlayer, releaseReadAloudAudio } from "../threads/readAloudPlayback";
import { getDictationPreview } from "../voice-input/dictationPreview";

/**
 * Voice mode on the phone means "you may speak to me now". It is a small card
 * over the chat (the chat stays readable, scrollable and tappable), on until
 * Erik stops it. While it is on:
 *
 * - Each reply that finishes is what the agent has to say, read as a short
 *   spoken summary.
 * - After a message is read the microphone opens for the answer; silence
 *   drops it again. Erik can talk any time: the card's button, volume down,
 *   an earbud tap. What he says is sent to the thread like a dictated message.
 * - It runs as a "call" (`native/voiceCall.ts`), so it goes on with the screen
 *   off; volume up reads the last message again.
 *
 * Outside voice mode the phone never speaks unprompted.
 *
 * Whether the microphone opens after a message is the reply mode, kept on this
 * phone: "Conversation" opens it, "Voice out only" (the default) reads and
 * waits, "Silent" says nothing. The card has the toggle.
 */
export const REPLY_MODES = ["conversation", "voice-out", "silent"] as const;
export type ReplyMode = (typeof REPLY_MODES)[number];

export const REPLY_MODE_LABELS: Record<ReplyMode, string> = {
  conversation: "Conversation",
  "voice-out": "Voice out only",
  silent: "Silent",
};

export const REPLY_MODE_DESCRIPTIONS: Record<ReplyMode, string> = {
  conversation: "Speaks, then opens voice input for your answer.",
  "voice-out": "Speaks, never opens voice input by itself.",
  silent: "Nothing is said aloud, text only.",
};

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
  readonly on: boolean;
  readonly threadId: string | null;
  readonly error: string | null;
  readonly replyMode: ReplyMode;
};

let state: VoiceModeState = {
  on: false,
  threadId: null,
  error: null,
  replyMode: "voice-out",
};
const listeners = new Set<() => void>();

function set(patch: Partial<VoiceModeState>) {
  state = { ...state, ...patch };
  voiceModeOpen.set(state.on);
  for (const listener of listeners) listener();
}

// The chosen reply mode outlives the app: read once at startup, written on every change.
const replyModeFile = new File(Paths.document, "voice-reply-mode.json");

async function restoreReplyMode() {
  if (!replyModeFile.exists) return;
  const stored = (JSON.parse(await replyModeFile.text()) as { mode?: unknown }).mode;
  const mode = REPLY_MODES.find((value) => value === stored);
  if (mode) set({ replyMode: mode });
}
void restoreReplyMode().catch(() => undefined);

function setReplyMode(replyMode: ReplyMode) {
  if (replyMode === state.replyMode) return;
  set({ replyMode });
  void Promise.resolve(replyModeFile.write(JSON.stringify({ mode: replyMode }))).catch(
    () => undefined,
  );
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

/** A reply that finished after voice mode came on is read as a short spoken summary. */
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
  // Silent: text only. Otherwise it is read, and the microphone opens after it
  // only in the Conversation mode.
  if (state.replyMode === "silent") return;
  voiceSession.say({
    key: reply.id,
    text: reply.text,
    mode: "summary",
    listen: state.replyMode === "conversation",
  });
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
  setReplyMode,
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
