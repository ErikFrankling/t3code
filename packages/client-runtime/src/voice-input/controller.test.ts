import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  resetVoiceInputGlobalsForTests,
  resolveTranscriptCommit,
  VoiceInputController,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceRecorder,
} from "./controller.ts";
import {
  VoiceTranscriptionError,
  type PreparedVoiceTranscription,
  type VoiceTranscriber,
} from "./transcription.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class TestRecorder implements VoiceRecorder {
  uri: string | null = "file:///voice.m4a";
  readonly prepareToRecordAsync = vi.fn(async () => undefined);
  readonly record = vi.fn();
  readonly stop = vi.fn(async () => undefined);
  readonly pause = vi.fn();
  readonly resume = vi.fn();
}

function preparedTranscription(
  transcribe: PreparedVoiceTranscription["transcribe"] = async () => "new text",
): PreparedVoiceTranscription {
  return { locale: "en-US", transcribe };
}

function preparedStreamingTranscription(
  finish: (options: { readonly signal: AbortSignal }) => Promise<string>,
): PreparedVoiceTranscription {
  return { ...preparedTranscription(), streaming: { finish } };
}

function draft(overrides: Partial<VoiceDraftSnapshot> = {}): VoiceDraftSnapshot {
  return {
    ownerKey: "environment:thread",
    text: "hello world",
    selection: { start: 6, end: 11 },
    ...overrides,
  };
}

function createHarness(
  overrides: Partial<VoiceInputControllerDependencies> = {},
  initialDraft = draft(),
) {
  const recorder = new TestRecorder();
  let currentDraft: VoiceDraftSnapshot | null = initialDraft;
  const commits: Array<{ text: string; selection: { start: number; end: number } }> = [];
  const deleted: string[] = [];
  const dependencies: VoiceInputControllerDependencies = {
    recorder,
    getTranscriber: () => ({ prepare: async () => preparedTranscription() }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => undefined,
    releaseRecording: async () => undefined,
    deleteRecording: (uri) => deleted.push(uri),
    readDraft: () => currentDraft,
    commitDraft: (text, selection) => commits.push({ text, selection }),
    onStateChange: vi.fn(),
    ...overrides,
  };
  return {
    controller: new VoiceInputController(dependencies),
    recorder,
    commits,
    deleted,
    setDraft: (next: VoiceDraftSnapshot | null) => {
      currentDraft = next;
    },
  };
}

describe("environment voice input", () => {
  beforeEach(() => resetVoiceInputGlobalsForTests());

  it("retries failed batch audio without recording again, then deletes it", async () => {
    const transcribe = vi
      .fn<PreparedVoiceTranscription["transcribe"]>()
      .mockRejectedValueOnce(new Error("inference failed"))
      .mockResolvedValueOnce("recovered text");
    const harness = createHarness({
      retryFailedRecording: true,
      getTranscriber: () => ({ prepare: async () => preparedTranscription(transcribe) }),
    });
    await harness.controller.start();
    await harness.controller.stop();
    expect(harness.controller.currentState.phase).toBe("error");
    expect(harness.deleted).toEqual([]);

    harness.setDraft(draft({ text: "updated ", selection: { start: 8, end: 8 } }));
    await harness.controller.start();
    expect(transcribe.mock.calls.map(([uri]) => uri)).toEqual([
      "file:///voice.m4a",
      "file:///voice.m4a",
    ]);
    expect(harness.recorder.record).toHaveBeenCalledOnce();
    expect(harness.commits[0]?.text).toBe("updated recovered text");
    expect(harness.deleted).toEqual(["file:///voice.m4a"]);
  });

  it("reports a saved recording's failed cloud transcription as retryable", async () => {
    const harness = createHarness({
      retryFailedRecording: true,
      getTranscriber: () => ({
        prepare: async () =>
          preparedTranscription(async () => {
            throw new VoiceTranscriptionError({
              code: "transcription-failed",
              message: "Google couldn’t transcribe this recording. Try again later.",
            });
          }),
      }),
    });
    await harness.controller.start();
    await harness.controller.stop();
    expect(harness.deleted).toEqual([]);
    expect(harness.controller.currentState).toMatchObject({
      phase: "error",
      error: "Google couldn’t transcribe this recording. Try again later.",
      errorAction: "retry",
      errorCode: "transcription-failed",
    });
  });

  it("deletes retained failed audio when the user cancels instead of retrying", async () => {
    const harness = createHarness({
      retryFailedRecording: true,
      getTranscriber: () => ({
        prepare: async () =>
          preparedTranscription(async () => {
            throw new Error("failed");
          }),
      }),
    });
    await harness.controller.start();
    await harness.controller.stop();
    harness.controller.cancel();
    expect(harness.deleted).toEqual(["file:///voice.m4a"]);
  });

  it("flushes capture before finishing a stream and commits once without a file", async () => {
    const events: string[] = [];
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: async () =>
          preparedStreamingTranscription(async () => {
            events.push("finish");
            return "new text";
          }),
      }),
    });
    harness.recorder.uri = null;
    harness.recorder.stop.mockImplementation(async () => {
      events.push("flush");
    });
    await harness.controller.start();
    await harness.controller.stop();
    expect(events).toEqual(["flush", "finish"]);
    expect(harness.commits).toEqual([
      { text: "hello new text", selection: { start: 14, end: 14 } },
    ]);
  });

  it("does not commit a late stream result after cancellation", async () => {
    const started = deferred<void>();
    const result = deferred<string>();
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: async () =>
          preparedStreamingTranscription(() => {
            started.resolve();
            return result.promise;
          }),
      }),
    });
    harness.recorder.uri = null;
    await harness.controller.start();
    const pending = harness.controller.stop();
    await started.promise;
    harness.controller.cancel();
    result.resolve("late result");
    await pending;
    expect(harness.commits).toEqual([]);
    expect(harness.controller.currentState.phase).toBe("idle");
  });

  it("closes a prepared stream when the microphone cannot start", async () => {
    let signal: AbortSignal | undefined;
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: async (options) => {
          signal = options.signal;
          return preparedStreamingTranscription(async () => "unused");
        },
      }),
    });
    harness.recorder.prepareToRecordAsync.mockRejectedValue(new Error("Microphone unavailable"));
    await harness.controller.start();
    expect(signal?.aborted).toBe(true);
    expect(harness.controller.currentState.phase).toBe("error");
  });

  it("commits the raw transcript once when cleanup is skipped", async () => {
    const started = deferred<void>();
    const processed = deferred<string>();
    const harness = createHarness({
      postProcess: async () => {
        started.resolve();
        return processed.promise;
      },
    });
    await harness.controller.start();
    const stopping = harness.controller.stop();
    await started.promise;
    expect(harness.controller.currentState.phase).toBe("post-processing");
    harness.controller.skipPostProcessing();
    await stopping;
    processed.resolve("late text");
    await processed.promise;
    expect(harness.commits).toEqual([
      { text: "hello new text", selection: { start: 14, end: 14 } },
    ]);
  });

  it("falls back to the raw transcript and reports a cleanup failure", async () => {
    const onPostProcessingError = vi.fn();
    const harness = createHarness({
      postProcess: async () => {
        throw new Error("provider failed");
      },
      onPostProcessingError,
    });
    await harness.controller.start();
    await harness.controller.stop();
    expect(harness.commits).toEqual([
      { text: "hello new text", selection: { start: 14, end: 14 } },
    ]);
    expect(onPostProcessingError).toHaveBeenCalledOnce();
  });
});

describe("resolveTranscriptCommit", () => {
  it.each([
    ["Hello", "world", "Hello world"],
    ["Hello", "世界", "Hello世界"],
    ["Hello", "𝟚", "Hello 𝟚"],
    ["你好", "世界", "你好世界"],
    ["café", "fermé", "café fermé"],
    ["Nghe\u0323\u0302", "An", "Nghe\u0323\u0302 An"],
  ])(
    "preserves script boundaries with an autodetected language: %s + %s",
    (text, spoken, expected) => {
      const captured = draft({ text, selection: { start: text.length, end: text.length } });
      expect(resolveTranscriptCommit(captured, captured, spoken, "auto")).toMatchObject({
        kind: "commit",
        text: expected,
      });
    },
  );

  it.each([
    ["Korean", "코드를", 3, "검토해 주세요", "ko_KR", "코드를 검토해 주세요"],
    ["a supplementary letter", "𞤀", 2, "𞤦", "ff-Adlm", "𞤀 𞤦"],
    ["a trailing combining mark", "नमस्ते", 6, "दुनिया", "hi-IN", "नमस्ते दुनिया"],
    ["a non-ASCII word after the caret", "Änderungen", 0, "Weitere", "de_DE", "Weitere Änderungen"],
    ["an accented word after the caret in auto", "école", 0, "une", "auto", "une école"],
    ["a decomposed transcript in auto", "ouvert", 0, "ferme\u0301", "auto", "ferme\u0301 ouvert"],
    ["spaceless Japanese", "修正キャッシュ", 7, "テストも", "ja-JP", "修正キャッシュテストも"],
    ["spaceless Thai", "โลก", 0, "สวัสดี", "th-TH", "สวัสดีโลก"],
    ["spaceless Mandarin after the caret", "你好", 2, "世界", "cmn-Hans-CN", "你好世界"],
    ["spaceless Mandarin before the caret", "世界", 0, "你好", "cmn-Hans-CN", "你好世界"],
  ])(
    "inserts at a caret with the recorded language's word spacing: %s",
    (_case, text, caret, spoken, locale, expected) => {
      const captured = draft({ text, selection: { start: caret, end: caret } });
      expect(resolveTranscriptCommit(captured, captured, spoken, locale)).toMatchObject({
        kind: "commit",
        text: expected,
      });
    },
  );

  it("replaces the recorded UTF-16 selection around emoji and composer tokens", () => {
    const text = "Fix 🧪 then $review please";
    const tokenStart = text.indexOf("$review");
    const captured = draft({
      text,
      selection: { start: tokenStart, end: tokenStart + "$review".length },
    });

    expect(resolveTranscriptCommit(captured, captured, "use the mobile skill", "en-US")).toEqual({
      kind: "commit",
      text: "Fix 🧪 then use the mobile skill please",
      selection: { start: tokenStart + "use the mobile skill".length, end: tokenStart + 20 },
    });
  });

  it.each([
    [
      "at the start of the selection",
      { start: 6, end: 11 },
      "hello [cite]world",
      "hello [cite]world new text",
    ],
    [
      "inside the selection",
      { start: 6, end: 11 },
      "hello wo[cite]rld",
      "hello wo[cite]rld new text",
    ],
    ["at the caret", { start: 6, end: 6 }, "hello [cite] world", "hello [cite] new text world"],
    [
      "that repeats the selection",
      { start: 0, end: 5 },
      "hello there hello world",
      "hello there hello new text world",
    ],
    [
      "that repeats the selection next to it",
      { start: 0, end: 5 },
      "hello hello world",
      "hello hello new text world",
    ],
  ])("keeps text inserted %s while recording", (_, selection, current, expected) => {
    const captured = draft({ text: "hello world", selection });
    const result = resolveTranscriptCommit(
      captured,
      draft({ text: current, selection: { start: 0, end: 0 } }),
      "new text",
      "en-US",
    );
    expect(result).toMatchObject({ kind: "commit", text: expected });
  });

  it("keeps every citation when several were inserted while recording", () => {
    const captured = draft({ text: "[todo", selection: { start: 0, end: 1 } });
    const current = "[A](t3-citation://v1/a)[todo[B](t3-citation://v1/b)";
    const result = resolveTranscriptCommit(
      captured,
      draft({ text: current, selection: { start: 0, end: 0 } }),
      "spoken",
      "en-US",
    );
    expect(result).toMatchObject({ kind: "commit", text: `${current} spoken` });
  });

  it("keeps surrogate pairs whole when an emoji changed while recording", () => {
    const captured = draft({ text: "🔔", selection: { start: 0, end: 0 } });
    const result = resolveTranscriptCommit(
      captured,
      draft({ text: "🤔", selection: { start: 0, end: 0 } }),
      "hello",
      "en-US",
    );
    expect(result).toMatchObject({ kind: "commit", text: "🤔hello" });
  });

  it("does not insert into a missing draft or another owner's draft", () => {
    const captured = draft();
    expect(resolveTranscriptCommit(captured, null, "text", "en-US")).toEqual({ kind: "stale" });
    expect(
      resolveTranscriptCommit(captured, draft({ ownerKey: "other" }), "text", "en-US"),
    ).toEqual({
      kind: "stale",
    });
  });
});

describe("VoiceInputController", () => {
  beforeEach(() => resetVoiceInputGlobalsForTests());

  it("a recording thrown away is deleted before dictation is idle again", async () => {
    const deletedWhenIdle: number[] = [];
    let harness: ReturnType<typeof createHarness>;
    harness = createHarness({
      onStateChange: (state) => {
        if (state.phase === "idle") deletedWhenIdle.push(harness.deleted.length);
      },
    });
    await harness.controller.start();
    harness.controller.cancelAndDelete();
    await vi.waitFor(() => expect(harness.controller.currentState.phase).toBe("idle"));
    expect(harness.deleted.length).toBeGreaterThan(0);
    expect(deletedWhenIdle.at(-1)).toBe(harness.deleted.length);
  });

  it("checks support and permission before recording", async () => {
    const unsupported = createHarness({ getTranscriber: () => null });
    await unsupported.controller.start();
    expect(unsupported.controller.currentState.error).toContain("not available");
    expect(unsupported.recorder.record).not.toHaveBeenCalled();

    const reason = new VoiceTranscriptionError({
      code: "unavailable",
      message: "This device requires iOS 26 or later.",
    });
    const configureRecording = vi.fn(async () => undefined);
    const unavailable = createHarness({
      configureRecording,
      getTranscriber: () => ({
        prepare: async () => {
          throw reason;
        },
      }),
    });
    await unavailable.controller.start();
    expect(unavailable.controller.currentState.error).toBe(reason.message);
    // Environment and web transcribers gate capture on consent checked during preparation.
    expect(configureRecording).not.toHaveBeenCalled();
    expect(unavailable.recorder.record).not.toHaveBeenCalled();

    const denied = createHarness({
      requestPermission: async () => ({ granted: false, canAskAgain: false }),
    });
    await denied.controller.start();
    expect(denied.controller.currentState.errorAction).toBe("settings");
    expect(denied.recorder.record).not.toHaveBeenCalled();
  });

  it.each(["permission", "transcription"] as const)(
    "clears %s errors when switching to another draft",
    async (failure) => {
      const harness = createHarness(
        failure === "permission"
          ? { requestPermission: async () => ({ granted: false, canAskAgain: false }) }
          : {
              getTranscriber: () => ({
                prepare: async () =>
                  preparedTranscription(async () => {
                    throw new Error("Transcription failed");
                  }),
              }),
            },
      );
      await harness.controller.start();
      await harness.controller.stop();
      expect(harness.controller.currentState).toMatchObject({
        phase: "error",
        error: expect.any(String),
        errorAction: failure === "permission" ? "settings" : "retry",
      });

      harness.setDraft(draft({ ownerKey: "environment:other-thread" }));
      harness.controller.ownerChanged();

      expect(harness.controller.currentState).toEqual({
        phase: "idle",
        error: null,
        errorAction: null,
      });
      expect(harness.commits).toEqual([]);
    },
  );

  it.each(["permission", "preparation", "recording"] as const)(
    "keeps the selected transcriber when preferences change during %s",
    async (changeDuring) => {
      const permission = deferred<{ granted: boolean; canAskAgain: boolean }>();
      const permissionEntered = deferred<void>();
      const preparation = deferred<void>();
      const preparationEntered = deferred<void>();
      const preparationSignals: AbortSignal[] = [];
      const transcriptionSignals: AbortSignal[] = [];
      const transcriber = (text: string): VoiceTranscriber => ({
        prepare: async ({ signal }) => {
          preparationSignals.push(signal);
          preparationEntered.resolve(undefined);
          await preparation.promise;
          return preparedTranscription(async (_uri, { signal }) => {
            transcriptionSignals.push(signal);
            return text;
          });
        },
      });
      const first = transcriber("first choice");
      const second = transcriber("second choice");
      let selected = first;
      const harness = createHarness({
        getTranscriber: () => selected,
        requestPermission: () => {
          permissionEntered.resolve(undefined);
          return permission.promise;
        },
      });

      const starting = harness.controller.start();
      await permissionEntered.promise;
      if (changeDuring === "permission") selected = second;
      permission.resolve({ granted: true, canAskAgain: true });
      await preparationEntered.promise;
      if (changeDuring === "preparation") selected = second;
      preparation.resolve(undefined);
      await starting;
      if (changeDuring === "recording") selected = second;
      await harness.controller.stop();

      expect(harness.commits.map((commit) => commit.text)).toEqual(["hello first choice"]);

      await harness.controller.start();
      await harness.controller.stop();

      expect(harness.commits.map((commit) => commit.text)).toEqual([
        "hello first choice",
        "hello second choice",
      ]);
      expect(preparationSignals).toHaveLength(2);
      expect(transcriptionSignals).toHaveLength(2);
      expect(transcriptionSignals[0]).toBe(preparationSignals[0]);
      expect(transcriptionSignals[1]).toBe(preparationSignals[1]);
      expect(preparationSignals[1]).not.toBe(preparationSignals[0]);
    },
  );

  it("records without a time limit and commits one final transcript", async () => {
    const harness = createHarness();
    await harness.controller.start();
    expect(harness.recorder.record).toHaveBeenCalledWith();
    await harness.controller.handleRecorderStatus({
      isFinished: true,
      hasError: false,
      error: null,
      url: "file:///previous-recording.m4a",
    });
    expect(harness.controller.currentState.phase).toBe("recording");

    const stopping = harness.controller.stop();
    harness.controller.handleRecorderStatus({
      isFinished: true,
      hasError: false,
      error: null,
      url: "file:///voice.m4a",
    });
    await stopping;

    expect(harness.commits).toEqual([
      { text: "hello new text", selection: { start: 14, end: 14 } },
    ]);
    expect(harness.deleted).toEqual(["file:///voice.m4a"]);
  });

  it.each(["cancel", "dispose", "ownerChanged"] as const)(
    "queues the next recording after %s until transcription and audio cleanup settle",
    async (action) => {
      const transcription = deferred<string>();
      const transcriptionEntered = deferred<AbortSignal>();
      const audioRelease = deferred<void>();
      const audioReleaseEntered = deferred<void>();
      const releaseRecording = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error("busy"))
        .mockImplementationOnce(() => {
          audioReleaseEntered.resolve(undefined);
          return audioRelease.promise;
        });
      const harness = createHarness({
        releaseRecording,
        getTranscriber: () => ({
          prepare: async () =>
            preparedTranscription((_uri, { signal }) => {
              transcriptionEntered.resolve(signal);
              return transcription.promise;
            }),
        }),
      });
      await harness.controller.start();
      const stopping = harness.controller.stop();
      const signal = await transcriptionEntered.promise;
      expect(signal.aborted).toBe(false);
      if (action === "ownerChanged") {
        harness.setDraft(draft({ ownerKey: "environment:other-thread" }));
      }
      harness.controller[action]();
      expect(signal.aborted).toBe(true);

      const prepare = vi.fn(async () => preparedTranscription());
      const next = createHarness({ getTranscriber: () => ({ prepare }) });
      const nextStart = next.controller.start();
      expect(next.controller.currentState).toEqual({
        phase: "preparing",
        error: null,
        errorAction: null,
      });
      expect(prepare).not.toHaveBeenCalled();
      expect(next.recorder.record).not.toHaveBeenCalled();

      transcription.resolve("late text");
      await audioReleaseEntered.promise;
      expect(prepare).not.toHaveBeenCalled();
      expect(next.recorder.prepareToRecordAsync).not.toHaveBeenCalled();
      audioRelease.resolve(undefined);
      await stopping;
      await nextStart;

      expect(harness.commits).toEqual([]);
      expect(harness.deleted).toEqual([]);
      expect(harness.controller.currentState.phase).toBe("idle");

      expect(next.controller.currentState.phase).toBe("recording");
      expect(prepare).toHaveBeenCalledTimes(1);
      await next.controller.interruptRecording();
    },
  );

  it("releases the microphone before transcription starts", async () => {
    const events: string[] = [];
    const harness = createHarness({
      releaseRecording: async () => {
        events.push("released");
      },
      getTranscriber: () => ({
        prepare: async () =>
          preparedTranscription(async () => {
            events.push("transcribed");
            return "done";
          }),
      }),
    });
    await harness.controller.start();
    await harness.controller.stop();

    expect(events).toEqual(["released", "transcribed"]);
  });

  it("starts streaming transcription during recording and commits only after stopping", async () => {
    const transcript = deferred<string>();
    const start = vi.fn(() => transcript.promise);
    const transcribe = vi.fn(async () => "replayed audio");
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: async () => ({ locale: "en-US", start, transcribe }),
      }),
    });
    await harness.controller.start();
    expect(start).toHaveBeenCalledWith("file:///voice.m4a", {
      signal: expect.any(AbortSignal),
    });
    expect(harness.controller.currentState.phase).toBe("recording");
    expect(harness.commits).toEqual([]);

    const stopping = harness.controller.stop();
    transcript.resolve("opening middle and final words");
    await stopping;
    expect(harness.commits[0]?.text).toBe("hello opening middle and final words");
    expect(transcribe).not.toHaveBeenCalled();
    expect(harness.deleted).toEqual(["file:///voice.m4a"]);
  });

  it("waits for canceled live inference before deleting its recording or starting again", async () => {
    const transcript = deferred<string>();
    const released = deferred<void>();
    let signal: AbortSignal | undefined;
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: async () => ({
          ...preparedTranscription(),
          start: (_uri: string, options: { signal: AbortSignal }) => {
            signal = options.signal;
            return transcript.promise;
          },
        }),
      }),
      deleteRecording: () => released.resolve(undefined),
    });
    await harness.controller.start();
    expect(signal).toBeDefined();
    // Fork: a plain cancel keeps the audio; the confirmed discard deletes it.
    harness.controller.cancelAndDelete();
    expect(signal?.aborted).toBe(true);
    const next = createHarness();
    const nextStart = next.controller.start();
    expect(next.recorder.record).not.toHaveBeenCalled();

    transcript.resolve("discard this");
    await released.promise;
    await nextStart;
    expect(harness.commits).toEqual([]);
    expect(next.controller.currentState.phase).toBe("recording");
    await next.controller.interruptRecording();
  });

  it("stops recording after a live inference failure and keeps the draft and the audio for retry", async () => {
    const transcript = deferred<string>();
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: async () => ({ ...preparedTranscription(), start: () => transcript.promise }),
      }),
    });
    await harness.controller.start();
    transcript.reject(
      new VoiceTranscriptionError({
        code: "transcription-failed",
        message: "Speech quota reached.",
      }),
    );
    await vi.waitFor(() => expect(harness.controller.currentState.phase).toBe("error"));
    expect(harness.controller.currentState).toMatchObject({
      phase: "error",
      error: "Speech quota reached.",
      errorAction: "retry",
    });
    expect(harness.recorder.stop).toHaveBeenCalled();
    expect(harness.commits).toEqual([]);
    // Fork: the audio stays on the device until its words reach the draft or the chat.
    expect(harness.deleted).toEqual([]);
    const next = createHarness();
    await next.controller.start();
    expect(next.controller.currentState.phase).toBe("recording");
    await next.controller.interruptRecording();
  });

  it("ignores a late transcript after the draft owner changes", async () => {
    const transcription = deferred<string>();
    const transcriptionEntered = deferred<void>();
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: async () =>
          preparedTranscription(() => {
            transcriptionEntered.resolve(undefined);
            return transcription.promise;
          }),
      }),
    });
    await harness.controller.start();
    const stopping = harness.controller.stop();
    await transcriptionEntered.promise;
    harness.setDraft(draft({ ownerKey: "environment:other-thread" }));
    transcription.resolve("late text");
    await stopping;

    expect(harness.commits).toEqual([]);
    expect(harness.controller.currentState.error).toContain("draft changed");
  });

  it("queues the next recording until canceled preparation settles", async () => {
    const preparation = deferred<PreparedVoiceTranscription>();
    const preparationEntered = deferred<AbortSignal>();
    const first = createHarness({
      getTranscriber: () => ({
        prepare: ({ signal }) => {
          preparationEntered.resolve(signal);
          return preparation.promise;
        },
      }),
    });
    const firstStart = first.controller.start();
    const signal = await preparationEntered.promise;
    first.controller.cancel();
    expect(signal.aborted).toBe(true);

    const next = createHarness();
    const nextStart = next.controller.start();
    expect(next.controller.currentState.phase).toBe("preparing");
    expect(next.recorder.prepareToRecordAsync).not.toHaveBeenCalled();

    preparation.resolve(preparedTranscription());
    await firstStart;
    expect(first.recorder.record).not.toHaveBeenCalled();
    await nextStart;
    expect(next.controller.currentState.phase).toBe("recording");
    await next.controller.interruptRecording();
  });

  it("still rejects a second start while the first recording is active", async () => {
    const first = createHarness();
    await first.controller.start();
    const next = createHarness();
    await next.controller.start();
    expect(next.controller.currentState.error).toContain("already active");
    expect(next.recorder.record).not.toHaveBeenCalled();
    await first.controller.interruptRecording();
  });

  it("does not start a canceled waiter or let it release another recording", async () => {
    const preparation = deferred<PreparedVoiceTranscription>();
    const preparationEntered = deferred<void>();
    const first = createHarness({
      getTranscriber: () => ({
        prepare: () => {
          preparationEntered.resolve(undefined);
          return preparation.promise;
        },
      }),
    });
    const firstStart = first.controller.start();
    await preparationEntered.promise;
    first.controller.dispose();

    const next = createHarness();
    const canceledStart = next.controller.start();
    next.controller.cancel();
    const nextStart = next.controller.start();
    preparation.resolve(preparedTranscription());
    await Promise.all([firstStart, canceledStart, nextStart]);

    expect(next.recorder.record).toHaveBeenCalledTimes(1);
    expect(next.deleted).toEqual([]);
    const blocked = createHarness();
    await blocked.controller.start();
    expect(blocked.controller.currentState.error).toContain("already active");
    await next.controller.interruptRecording();
  });

  it("keeps an interrupted recording even if its native recorder was already disposed", async () => {
    const harness = createHarness();
    await harness.controller.start();
    harness.recorder.stop.mockRejectedValueOnce(new Error("recorder released"));
    Object.defineProperty(harness.recorder, "uri", {
      get() {
        throw new Error("recorder released");
      },
    });

    await expect(harness.controller.interruptRecording()).resolves.toBeUndefined();
    expect(harness.deleted).toEqual([]);
    const next = createHarness();
    await next.controller.start();
    expect(next.controller.currentState.phase).toBe("recording");
    await next.controller.interruptRecording();
  });

  it("keeps the new abort controller when restarting the same composer after cancellation", async () => {
    const transcription = deferred<string>();
    const transcriptionEntered = deferred<void>();
    const prepare = vi
      .fn<VoiceTranscriber["prepare"]>()
      .mockResolvedValueOnce(
        preparedTranscription(() => {
          transcriptionEntered.resolve(undefined);
          return transcription.promise;
        }),
      )
      .mockResolvedValue(preparedTranscription());
    const harness = createHarness({ getTranscriber: () => ({ prepare }) });
    await harness.controller.start();
    const stopping = harness.controller.stop();
    await transcriptionEntered.promise;
    harness.controller.cancel();
    const restarting = harness.controller.start();
    transcription.resolve("late text");
    await Promise.all([stopping, restarting]);
    await harness.controller.stop();

    expect(harness.commits).toEqual([
      { text: "hello new text", selection: { start: 14, end: 14 } },
    ]);
    expect(harness.controller.currentState.phase).toBe("idle");
  });

  it("does not start the microphone for an owner that changed during preparation", async () => {
    const preparation = deferred<PreparedVoiceTranscription>();
    const preparationEntered = deferred<void>();
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: () => {
          preparationEntered.resolve(undefined);
          return preparation.promise;
        },
      }),
    });
    const starting = harness.controller.start();
    await preparationEntered.promise;
    harness.setDraft(draft({ ownerKey: "environment:other-thread", text: "other draft" }));
    preparation.resolve(preparedTranscription());
    await starting;

    expect(harness.recorder.record).not.toHaveBeenCalled();
    expect(harness.controller.currentState.error).toContain("no longer available");
  });

  it("keeps the words of an interrupted recording: they go to the draft, not the chat", async () => {
    let abortedAtTranscribe: boolean | null = null;
    const transcribe = vi.fn(async () => {
      abortedAtTranscribe = (await preparationEntered.promise).aborted;
      return "kept";
    });
    const preparationEntered = deferred<AbortSignal>();
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: async ({ signal }) => {
          preparationEntered.resolve(signal);
          return preparedTranscription(transcribe);
        },
      }),
    });
    await harness.controller.start();
    await preparationEntered.promise;
    harness.recorder.uri = "file:///reset-empty.m4a";
    await harness.controller.handleRecorderStatus({
      isFinished: true,
      hasError: true,
      error: "Audio route changed",
      url: "file:///voice.m4a",
    });

    expect(transcribe).toHaveBeenCalledWith("file:///voice.m4a", expect.anything());
    // The interruption itself never cancels; cleanup after the commit may.
    expect(abortedAtTranscribe).toBe(false);
    expect(harness.commits).toEqual([{ text: "hello kept", selection: { start: 10, end: 10 } }]);
    // Deleted only now that its words are in the draft.
    expect(harness.deleted).toContain("file:///voice.m4a");
  });

  it("never starts capture after the stream fails while the microphone is opening", async () => {
    const opened = deferred<void>();
    const waiting = deferred<void>();
    const releaseRecording = vi.fn(async () => {});
    const harness = createHarness({ releaseRecording });
    harness.recorder.prepareToRecordAsync.mockImplementationOnce(() => {
      waiting.resolve();
      return opened.promise.then(() => undefined);
    });
    const starting = harness.controller.start();
    await waiting.promise;
    harness.controller.interruptRecording("Environment is busy");
    opened.resolve();
    await starting;
    expect(harness.recorder.record).not.toHaveBeenCalled();
    expect(harness.controller.currentState).toMatchObject({
      phase: "error",
      error: "Environment is busy",
    });
    expect(releaseRecording).toHaveBeenCalledOnce();
  });

  it("cancels preparation when the app reaches the background", async () => {
    const preparation = deferred<PreparedVoiceTranscription>();
    const preparationEntered = deferred<AbortSignal>();
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: ({ signal }) => {
          preparationEntered.resolve(signal);
          return preparation.promise;
        },
      }),
    });
    const starting = harness.controller.start();
    const signal = await preparationEntered.promise;
    harness.controller.appMovedToBackground();
    expect(signal.aborted).toBe(true);
    preparation.resolve(preparedTranscription());
    await starting;

    expect(harness.recorder.record).not.toHaveBeenCalled();
    expect(harness.controller.currentState.error).toContain("background");
  });

  describe("pause and resume", () => {
    it("holds the recording and continues the same one", async () => {
      const harness = createHarness();
      await harness.controller.start();
      harness.controller.pause();

      expect(harness.recorder.pause).toHaveBeenCalledTimes(1);
      expect(harness.controller.currentState).toMatchObject({ phase: "recording", paused: true });
      // A second pause does nothing; nothing was stopped or deleted.
      harness.controller.pause();
      expect(harness.recorder.pause).toHaveBeenCalledTimes(1);
      expect(harness.recorder.stop).not.toHaveBeenCalled();
      expect(harness.deleted).toEqual([]);

      harness.controller.resume();
      expect(harness.recorder.resume).toHaveBeenCalledTimes(1);
      expect(harness.controller.currentState).toMatchObject({ phase: "recording", paused: false });
      expect(harness.recorder.record).toHaveBeenCalledTimes(1);
    });

    it("sends what was said when stopped while paused", async () => {
      const harness = createHarness();
      await harness.controller.start();
      harness.controller.pause();
      await harness.controller.stop();

      expect(harness.recorder.stop).toHaveBeenCalled();
      expect(harness.commits).toEqual([
        { text: "hello new text", selection: { start: 14, end: 14 } },
      ]);
      expect(harness.controller.currentState.phase).toBe("idle");
    });

    it("Edit puts the words into the draft instead of sending them", async () => {
      const deliver = vi.fn(async () => null);
      const harness = createHarness({
        getTranscriber: () => ({
          prepare: async () => ({ ...preparedTranscription(async () => "to edit"), deliver }),
        }),
      });
      await harness.controller.start();
      await harness.controller.stopToDraft();

      expect(deliver).not.toHaveBeenCalled();
      expect(harness.commits).toEqual([
        { text: "hello to edit", selection: { start: 13, end: 13 } },
      ]);
    });

    it("has no pause without a recorder that can hold", async () => {
      const recorder = Object.assign(new TestRecorder(), { pause: undefined, resume: undefined });
      const harness = createHarness({ recorder });
      await harness.controller.start();
      harness.controller.pause();

      expect(harness.controller.canPause).toBe(false);
      expect(harness.controller.currentState.paused).toBeUndefined();
    });
  });

  describe("a failed transcription is tried again by itself", () => {
    function timers() {
      const pending: Array<{ run: () => void; ms: number; cancelled: boolean }> = [];
      return {
        pending,
        setTimer: (run: () => void, ms: number) => {
          const timer = { run, ms, cancelled: false };
          pending.push(timer);
          return () => {
            timer.cancelled = true;
          };
        },
        /** Fires the timer waiting now, then lets the retry settle. */
        async fire() {
          const timer = pending.findLast((candidate) => !candidate.cancelled);
          if (!timer) throw new Error("no timer is waiting");
          timer.cancelled = true;
          timer.run();
          for (let tick = 0; tick < 20; tick++) await Promise.resolve();
        },
      };
    }

    it("until it works, waiting longer each time; the words go to the draft", async () => {
      const clock = timers();
      const transcribe = vi
        .fn<PreparedVoiceTranscription["transcribe"]>()
        .mockRejectedValueOnce(new Error("server down"))
        .mockRejectedValueOnce(new Error("server down"))
        .mockRejectedValueOnce(new Error("server down"))
        .mockResolvedValueOnce("kept");
      const harness = createHarness({
        setTimer: clock.setTimer,
        getTranscriber: () => ({ prepare: async () => preparedTranscription(transcribe) }),
      });
      await harness.controller.start();
      await harness.controller.stop();

      expect(harness.controller.failedRecording).toBe("file:///voice.m4a");
      expect(harness.controller.currentState.error).toBe("Saved, retrying by itself.");
      expect(harness.deleted).toEqual([]);
      await clock.fire();
      await clock.fire();
      await clock.fire();

      expect(clock.pending.map((timer) => timer.ms)).toEqual([5_000, 15_000, 30_000]);
      expect(harness.commits).toEqual([{ text: "hello kept", selection: { start: 10, end: 10 } }]);
      expect(harness.controller.failedRecording).toBeNull();
      expect(harness.controller.currentState.phase).toBe("idle");
      // Deleted only now that its words are in the draft.
      expect(harness.deleted).toEqual(["file:///voice.m4a"]);
      expect(clock.pending.filter((timer) => !timer.cancelled)).toEqual([]);
    });

    it("waits while another chat is open, so the words never land in the wrong draft", async () => {
      const clock = timers();
      const transcribe = vi
        .fn<PreparedVoiceTranscription["transcribe"]>()
        .mockRejectedValueOnce(new Error("server down"))
        .mockResolvedValueOnce("kept");
      const harness = createHarness({
        setTimer: clock.setTimer,
        getTranscriber: () => ({ prepare: async () => preparedTranscription(transcribe) }),
      });
      await harness.controller.start();
      await harness.controller.stop();
      harness.setDraft(draft({ ownerKey: "environment:other-thread" }));
      await clock.fire();

      expect(transcribe).toHaveBeenCalledTimes(1);
      expect(harness.commits).toEqual([]);
      harness.setDraft(draft());
      await clock.fire();

      expect(harness.commits).toEqual([{ text: "hello kept", selection: { start: 10, end: 10 } }]);
    });

    it("stops when the recording is discarded", async () => {
      const clock = timers();
      const harness = createHarness({
        setTimer: clock.setTimer,
        getTranscriber: () => ({
          prepare: async () => preparedTranscription(async () => Promise.reject(new Error("down"))),
        }),
      });
      await harness.controller.start();
      await harness.controller.stop();
      harness.controller.discardFailed();

      expect(clock.pending.every((timer) => timer.cancelled)).toBe(true);
      expect(harness.deleted).toEqual(["file:///voice.m4a"]);
    });

    it("does not try again when there was no speech", async () => {
      const clock = timers();
      const harness = createHarness({
        setTimer: clock.setTimer,
        getTranscriber: () => ({ prepare: async () => preparedTranscription(async () => "  ") }),
      });
      await harness.controller.start();
      await harness.controller.stop();

      expect(harness.controller.currentState.error).toBe("No speech was detected.");
      expect(clock.pending).toEqual([]);
      expect(harness.deleted).toEqual([]);
    });
  });
});
