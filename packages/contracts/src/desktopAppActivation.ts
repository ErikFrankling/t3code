import * as Schema from "effect/Schema";

import { ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION = 1 as const;

export const DesktopAppActivationPlatform = Schema.Literals(["darwin", "linux", "win32"]);
export type DesktopAppActivationPlatform = typeof DesktopAppActivationPlatform.Type;

export const DesktopAppActivationRequest = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  type: Schema.Literal("open-workspace"),
  workspaceRoot: TrimmedNonEmptyString,
  platform: DesktopAppActivationPlatform,
});
export type DesktopAppActivationRequest = typeof DesktopAppActivationRequest.Type;

export const DesktopAppActivationErrorCode = Schema.Literals([
  "invalid-request",
  "renderer-unavailable",
  "environment-unavailable",
  "platform-mismatch",
  "project-create-failed",
  "thread-open-failed",
  "request-timeout",
  "internal-error",
]);
export type DesktopAppActivationErrorCode = typeof DesktopAppActivationErrorCode.Type;

export const DesktopAppActivationSuccess = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Literal(true),
  projectId: ProjectId,
  threadId: ThreadId,
});
export type DesktopAppActivationSuccess = typeof DesktopAppActivationSuccess.Type;

export const DesktopAppActivationFailure = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Literal(false),
  code: DesktopAppActivationErrorCode,
  message: TrimmedNonEmptyString,
});
export type DesktopAppActivationFailure = typeof DesktopAppActivationFailure.Type;

export const DesktopAppActivationResponse = Schema.Union([
  DesktopAppActivationSuccess,
  DesktopAppActivationFailure,
]);
export type DesktopAppActivationResponse = typeof DesktopAppActivationResponse.Type;

/**
 * Dictation in any desktop window.
 * A global hotkey sends the one that is recording without focusing T3 Code
 * (`t3 app dictation --send`); `status` tells whether any window records.
 */
export const DesktopDictationRequest = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  type: Schema.Literal("dictation"),
  action: Schema.Literals(["send", "status"]),
});
export type DesktopDictationRequest = typeof DesktopDictationRequest.Type;

export const DesktopDictationStatus = Schema.Struct({
  /** Some window has its microphone open (paused does not count). */
  recording: Schema.Boolean,
});
export type DesktopDictationStatus = typeof DesktopDictationStatus.Type;

export const DesktopDictationErrorCode = Schema.Literals(["no-recording"]);
export type DesktopDictationErrorCode = typeof DesktopDictationErrorCode.Type;

export const DesktopDictationResponse = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
    requestId: TrimmedNonEmptyString,
    ok: Schema.Literal(true),
    action: Schema.Literals(["send", "status"]),
    dictation: DesktopDictationStatus,
  }),
  Schema.Struct({
    version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
    requestId: TrimmedNonEmptyString,
    ok: Schema.Literal(false),
    code: DesktopDictationErrorCode,
    message: TrimmedNonEmptyString,
  }),
]);
export type DesktopDictationResponse = typeof DesktopDictationResponse.Type;

/** Everything the desktop app control socket accepts. */
export const DesktopAppControlRequest = Schema.Union([
  DesktopAppActivationRequest,
  DesktopDictationRequest,
]);
export type DesktopAppControlRequest = typeof DesktopAppControlRequest.Type;

export const DesktopAppControlResponse = Schema.Union([
  DesktopAppActivationResponse,
  DesktopDictationResponse,
]);
export type DesktopAppControlResponse = typeof DesktopAppControlResponse.Type;
