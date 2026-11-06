import { useMessages } from "gt-react-native";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import {
  AudioModule,
  RecordingPresets,
  getRecordingPermissionsAsync,
  type RecordingStatus,
} from "expo-audio";
import { Directory, File, Paths } from "expo-file-system";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { useCallback, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { makeMutable } from "react-native-reanimated";

import {
  type MicrophoneEntry,
  microphoneOrder,
  preferredMicrophoneInput,
  rememberMicrophones,
} from "../../lib/microphonePriority";
import { createVoiceRecorder } from "../../native/voiceRecorder";
import {
  beginDictationStream,
  endDictationStream,
  getLocalVoiceTranscriber,
  type ResolveDictationConnection,
} from "../../native/voiceTranscription";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentSession } from "../../state/session";
import { getNativeShowcaseScene } from "../showcase/nativeShowcaseScene";
import {
  resolveVoiceInputState,
  voiceInputBlocksSubmission,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import { voiceCall } from "../../native/voiceCall";
import { createCallVoiceRecorder } from "./callVoiceRecorder";
import { configureVoiceRecordingAudio, releaseVoiceRecordingAudio } from "./voiceRecordingAudio";
import { createLazyVoiceRecorder } from "./lazyVoiceRecorder";
import { VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";
import { VoiceInputSession } from "./voiceInputSession";
import { createVoiceRecordingPermission } from "./voiceRecordingPermission";
import {
  cloudVoiceKeysAtom,
  disconnectedVoiceDestinationAtom,
  voiceGrantAtom,
  voiceRouteAtom,
  voiceSpeechStatusAtom,
} from "./voiceDestination";
import { subscribeAppActive } from "../../lib/appState";
import { makePermissionStatusAtom } from "../../lib/permissionStatusAtom";
import { whenLaunchSettled } from "../../lib/launchSettled";
import {
  acquireAudioSession,
  activateAudioSession,
  releaseAudioSession,
} from "../../lib/audioSession";
import * as Option from "effect/Option";

// The native constructor expects platform-flattened options, as built by useAudioRecorder.
const { ios: IOS_RECORDING_OPTIONS, android: ANDROID_RECORDING_OPTIONS } =
  RecordingPresets.HIGH_QUALITY;
const VOICE_RECORDING_OPTIONS = {
  extension: RecordingPresets.HIGH_QUALITY.extension,
  sampleRate: RecordingPresets.HIGH_QUALITY.sampleRate,
  numberOfChannels: RecordingPresets.HIGH_QUALITY.numberOfChannels,
  bitRate: RecordingPresets.HIGH_QUALITY.bitRate,
  isMeteringEnabled: true,
  ...(Platform.OS === "ios" ? IOS_RECORDING_OPTIONS : ANDROID_RECORDING_OPTIONS),
  // Android dictation uploads the file while it grows, which needs AAC in ADTS
  // (MPEG-4 is unreadable until stopped). Speech needs no more than 16 kHz mono.
  ...(Platform.OS === "android"
    ? {
        // Kept in the app's documents, not the cache Android may clear: a recording
        // survives the app being killed or the phone dying, and is offered again.
        directory: "document" as const,
        extension: ".aac",
        outputFormat: "aac_adts",
        audioEncoder: "aac",
        sampleRate: 16000,
        numberOfChannels: 1,
        bitRate: 48000,
      }
    : {}),
};

function keepScreenAwake(tag: string): () => void {
  const activation = activateKeepAwakeAsync(tag);
  void activation.catch(() => {});
  // Release after activation settles, even if the recording ends immediately.
  return () => void activation.then(() => deactivateKeepAwake(tag)).catch(() => {});
}

export const deviceMicrophoneOrder = (saved?: ReadonlyArray<MicrophoneEntry>) =>
  microphoneOrder(saved, Platform.OS === "android" ? "android" : "ios");

/**
 * The composer dictating now, set by the voice input session. Android hands the
 * recording to the environment's speech service, so its transcriber asks this
 * for the connection when a dictation starts.
 */
let currentDictationConnection: ResolveDictationConnection = () => null;

/**
 * "checking" until the first availability probe settles; re-probed on foreground. The Android
 * probe binds Google's speech service, so it waits until the launch splash is gone.
 */
export const localVoiceTranscriberAtom = makePermissionStatusAtom<
  VoiceTranscriber | null | "checking"
>({
  label: "mobile:voice-input:transcriber",
  initial: "checking",
  read: async () => {
    if (Platform.OS === "android") await whenLaunchSettled();
    return getLocalVoiceTranscriber(() => currentDictationConnection()).catch(() => null);
  },
}).pipe(Atom.keepAlive);

export const rawAudioChoiceAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) && preferences.value.dictationEnabled !== false
    ? preferences.value.rawAudioEnabled
    : false;
});

const dictationEnabledAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences) || preferences.value.dictationEnabled === false)
    return false;
  const destination = get(voiceGrantAtom)?.destination;
  if (!destination) return true;
  if (destination.kind === "cloud") {
    const keysAtom = cloudVoiceKeysAtom(destination.environmentId);
    const keys = get(keysAtom);
    if (!AsyncResult.isSuccess(keys) || keys.value?.[destination.provider]) return true;
    if (!keys.waiting) get.addFinalizer(subscribeAppActive(() => get.refresh(keysAtom)));
    return false;
  }
  const statusAtom = voiceSpeechStatusAtom(destination.environmentId);
  const result = get(statusAtom);
  const status = AsyncResult.getOrElse(result, () => null);
  if (!status?.supported || status.state !== "missing-model") return status?.supported ?? true;
  if (!result.waiting) get.addFinalizer(subscribeAppActive(() => get.refresh(statusAtom)));
  return false;
});

export const voiceInputAvailableAtom = Atom.make((get) => {
  if (!get(dictationEnabledAtom)) return false;
  if (getNativeShowcaseScene() !== null) return true;
  const route = get(voiceRouteAtom);
  if (route) return route.transcriber !== null;
  const transcriber = get(localVoiceTranscriberAtom);
  return transcriber !== null && transcriber !== "checking";
});

/**
 * The app has one microphone and one dictation at a time, so the session
 * lives for the registry's lifetime rather than any screen's.
 */
export const voiceInputAtom = Atom.make((get) => {
  const registry = get.registry;
  // Mounted so the recorder can read known microphones synchronously.
  get.mount(mobilePreferencesAtom);
  const audioLevels = makeMutable<ReadonlyArray<number>>(
    Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0),
  );
  let keepAwakeSequence = 0;
  let recordingMicrophoneOrder: ReadonlyArray<MicrophoneEntry> | null = null;
  const permission = createVoiceRecordingPermission(() => {
    // In voice mode the call's service keeps recording with the screen off.
    if (!voiceCall.active) void session.controller.appMovedToBackground();
  });
  const recorder = createLazyVoiceRecorder({
    getDestination: () =>
      session.getSnapshot().rawAudio || registry.get(voiceRouteAtom) !== null
        ? "environment"
        : "local",
    create: (destination) =>
      voiceCall.active
        ? createCallVoiceRecorder()
        : destination === "local"
          ? createVoiceRecorder(VOICE_RECORDING_OPTIONS)
          : new AudioModule.AudioRecorder(VOICE_RECORDING_OPTIONS),
    onStatus: (status: RecordingStatus) => {
      session.controller.handleRecorderStatus({
        isFinished: status.isFinished,
        hasError: status.hasError || status.mediaServicesDidReset === true,
        error: status.error,
        url: status.url,
      });
    },
    selectInput: (inputs) => {
      const known = recordingMicrophoneOrder;
      if (!known) return null;
      const order = rememberMicrophones(known, inputs);
      if (order !== known) {
        void runAtomCommand(registry, saveMobilePreferences, {
          transform: (current) => ({
            microphones: rememberMicrophones(deviceMicrophoneOrder(current.microphones), inputs),
          }),
        });
      }
      return preferredMicrophoneInput(inputs, order);
    },
  });
  const resolveDictationConnection = () => {
    const target = session.dictation;
    if (!target) return null;
    const connection = () =>
      Option.getOrNull(
        registry.get(environmentSession.preparedConnectionValueAtom(target.environmentId)),
      );
    return { connection, target };
  };
  currentDictationConnection = resolveDictationConnection;
  const session: VoiceInputSession = new VoiceInputSession({
    recorder,
    recordingDurationMillis: () => recorder.getStatus()?.durationMillis,
    canStart: (rawAudio) =>
      rawAudio ? registry.get(rawAudioChoiceAtom) === true : registry.get(voiceInputAvailableAtom),
    getTranscriber: () => {
      const route = registry.get(voiceRouteAtom);
      if (route) return route.transcriber;
      const transcriber = registry.get(localVoiceTranscriberAtom);
      return transcriber === "checking" ? null : transcriber;
    },
    requestPermission: async () => {
      // Android shows its permission activity even for a granted permission,
      // which pauses the app; ask only when needed.
      const current = await getRecordingPermissionsAsync();
      if (current.granted) return current;
      return permission.requestPermission();
    },
    configureRecording: async () => {
      const current = registry.get(mobilePreferencesAtom);
      const preferences = AsyncResult.isSuccess(current)
        ? current.value
        : await Effect.runPromise(
            AtomRegistry.getResult(registry, mobilePreferencesAtom).pipe(
              Effect.orElseSucceed(() => null),
            ),
          );
      recordingMicrophoneOrder = preferences
        ? deviceMicrophoneOrder(preferences.microphones)
        : null;
      const builtInMicFirst =
        Platform.OS === "ios" && recordingMicrophoneOrder?.[0]?.kind === "builtIn";
      // iOS doNotMix adds ~800 ms to AVAudioSession.setActive(true) even when idle.
      await configureVoiceRecordingAudio({
        allowBluetoothRecording: !builtInMicFirst,
        mixWithOthers: Platform.OS === "ios",
      });
    },
    // A recording whose transcription failed (no network, the server down)
    // is tried again by itself until its words reach the draft.
    setTimer: (run, ms) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
    releaseRecording: releaseVoiceRecordingAudio,
    deleteRecording: (uri) => new File(uri).delete(),
    sampleRecording: () => {
      const status = recorder.getStatus();
      return status?.isRecording
        ? { durationMillis: status.durationMillis, metering: status.metering }
        : null;
    },
    publishAudioLevels: (levels) => audioLevels.set(levels),
    keepAwake: () => keepScreenAwake(`voice-input:${++keepAwakeSequence}`),
  });
  get.subscribe(voiceRouteAtom, () => {
    if (!session.getSnapshot().rawAudio) session.controller.cancel();
  });
  get.subscribe(rawAudioChoiceAtom, (enabled) => {
    const { rawAudio, state } = session.getSnapshot();
    if (!enabled && rawAudio && (state.phase === "preparing" || state.phase === "error")) {
      session.controller.cancel();
    }
  });
  get.subscribe(voiceInputAvailableAtom, (available) => {
    if (
      !available &&
      !session.getSnapshot().rawAudio &&
      session.controller.currentState.phase === "preparing"
    ) {
      session.controller.cancel();
    }
  });
  // Android uploads the growing recording so the live draft shows while you talk.
  let streamPhase = session.getSnapshot().state.phase;
  const unsubscribeStream = session.subscribe(() => {
    const phase = session.getSnapshot().state.phase;
    if (phase === streamPhase) return;
    streamPhase = phase;
    if (phase === "recording") beginDictationStream(recorder.uri, session.ownerKey);
    else if (phase === "idle" || phase === "error") endDictationStream();
    // The controller deletes a delivered recording right after it goes idle,
    // in the same tick; look for kept files only after that.
    if (phase === "idle") setTimeout(offerKeptRecording, 0);
  });
  // A recording is deleted only once its words reached the chat or the draft,
  // so any file still here when dictation is idle is one that did not (the app
  // was killed, the phone died, a stop failed): offer it with Retry and Save.
  const offerKeptRecording = () => {
    const controller = session.controller;
    if (Platform.OS !== "android" || controller.currentState.phase !== "idle") return;
    if (controller.failedRecording) return;
    const kept = keptRecordings();
    const newest = kept[0];
    if (!newest) return;
    controller.adoptKeptRecording(
      newest.uri,
      // Short enough for two lines beside Retry, Save and the send button.
      kept.length > 1 ? `${kept.length} recordings saved, not sent.` : "Recording saved, not sent.",
    );
  };
  offerKeptRecording();
  // The next recording uses the recorder for the mode: the call's own while
  // voice mode runs, expo-audio's otherwise.
  const unsubscribeVoiceCall = voiceCall.subscribe(() => recorder.release());
  get.addFinalizer(() => {
    unsubscribeStream();
    unsubscribeVoiceCall();
    permission.dispose();
    session.dispose();
    recorder.release();
  });
  return { session, audioLevels };
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:voice-input"));

export function useGlobalVoiceInput() {
  const { session, audioLevels } = useAtomValue(voiceInputAtom);
  const isTranscriberAvailable = useAtomValue(voiceInputAvailableAtom);
  const disconnectedDestination = useAtomValue(disconnectedVoiceDestinationAtom);
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const m = useMessages();
  return {
    ...snapshot,
    state: resolveVoiceInputState(snapshot.state, m),
    ownerFocused: snapshot.ownerKey !== null && snapshot.focusedOwners.has(snapshot.ownerKey),
    isAvailable: isTranscriberAvailable,
    disconnectedDestination,
    canRetry: !snapshot.rawAudio && isTranscriberAvailable,
    audioLevels,
    isBusy: voiceInputBlocksSubmission(snapshot.state),
    session,
    stop: () => session.controller.stop(),
    cancel: useCallback(() => {
      if (snapshot.state.phase === "error" && session.getSnapshot().state !== snapshot.state)
        return;
      session.cancel(snapshot.ownerKey);
    }, [session, snapshot.ownerKey, snapshot.state]),
  };
}

/** Recordings on the device that were never sent or put into a draft, newest first. */
function keptRecordings(): File[] {
  const files: File[] = [];
  const add = (directory: Directory, match: (name: string) => boolean) => {
    try {
      if (!directory.exists) return;
      for (const entry of directory.list()) {
        if (entry instanceof File && match(entry.name) && (entry.size ?? 0) > 0) files.push(entry);
      }
    } catch {}
  };
  add(new Directory(Paths.document, "Audio"), (name) => name.endsWith(".aac"));
  // Where recordings were kept before (the cache), in case an old one survived.
  add(new Directory(Paths.cache, "Audio"), (name) => name.endsWith(".aac"));
  // Voice mode's turns (they were kept in the cache before).
  add(
    new Directory(Paths.cache),
    (name) => name.startsWith("voice-call-") && name.endsWith(".aac"),
  );
  return files.sort((a, b) => (b.modificationTime ?? 0) - (a.modificationTime ?? 0));
}
