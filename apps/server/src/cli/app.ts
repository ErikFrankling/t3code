// oxlint-disable effecttsgo/global-timers -- The Node socket client owns its response deadline and clears it on every completion path.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect stat follows symlinks; IPC ownership validation requires lstat.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import {
  DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
  DesktopAppActivationErrorCode,
  DesktopAppControlResponse,
  type DesktopAppControlRequest,
  DesktopDictationStatus,
  type DesktopDictationRequest,
  type DesktopAppActivationPlatform,
  type DesktopAppActivationRequest,
} from "@t3tools/contracts/desktopAppActivation";
import {
  MACOS_SOCKET_RECLAIM_INTERVAL_MS,
  resolveDesktopAppControlAddress,
  type DesktopAppControlAddress,
} from "@t3tools/shared/desktopAppControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";

import { expandHomePath, resolveBaseDir } from "../os-jank.ts";
import { baseDirFlag } from "./config.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { Flag } from "effect/cli";

const CLI_RESPONSE_TIMEOUT_MS = 17_000;
const SOCKET_RETRY_MS = 200;
const MAX_RESPONSE_BYTES = 64 * 1024;
const isDesktopAppControlResponse = Schema.is(DesktopAppControlResponse);
const isDesktopAppActivationErrorCode = Schema.is(DesktopAppActivationErrorCode);
const encodeDictationStatus = Schema.encodeSync(Schema.fromJsonString(DesktopDictationStatus));

export class DesktopAppSshUnsupportedError extends Schema.TaggedError<DesktopAppSshUnsupportedError>()(
  "DesktopAppSshUnsupportedError",
  {},
) {
  override get message(): string {
    return "`t3 app` only controls a desktop app on the same machine. It cannot run over SSH.";
  }
}

export class DesktopAppPlatformUnsupportedError extends Schema.TaggedError<DesktopAppPlatformUnsupportedError>()(
  "DesktopAppPlatformUnsupportedError",
  { platform: Schema.String },
) {
  override get message(): string {
    return `\`t3 app\` is not supported on ${this.platform}.`;
  }
}

export class DesktopAppUnreachableError extends Schema.TaggedError<DesktopAppUnreachableError>()(
  "DesktopAppUnreachableError",
  {
    candidateAddresses: Schema.Array(Schema.String),
    requestId: Schema.String,
    workspaceRoot: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Could not reach the T3 Code desktop app. Start or update the desktop app on this machine, then run `t3 app` again. A running T3 Code server is not enough.";
  }
}

export class DesktopAppRequestFailedError extends Schema.TaggedError<DesktopAppRequestFailedError>()(
  "DesktopAppRequestFailedError",
  {
    code: DesktopAppActivationErrorCode,
    requestId: Schema.String,
    workspaceRoot: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `T3 Code could not open ${this.workspaceRoot} (${this.code}).`;
  }
}

function isDesktopPlatform(platform: NodeJS.Platform): platform is DesktopAppActivationPlatform {
  return platform === "darwin" || platform === "linux" || platform === "win32";
}

async function sendDesktopAppActivationRequest(
  input: {
    readonly address: DesktopAppControlAddress;
    readonly fallbackAddress?: DesktopAppControlAddress;
    readonly userId: number | undefined;
    readonly request: DesktopAppControlRequest;
  },
  retryMs = "platform" in input.request && input.request.platform === "darwin"
    ? MACOS_SOCKET_RECLAIM_INTERVAL_MS + SOCKET_RETRY_MS
    : 0,
): Promise<DesktopAppControlResponse> {
  // An older desktop may need one poll to reclaim the socket. Never replay a sent request.
  const unavailable = async (error: Error) => {
    if (retryMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, SOCKET_RETRY_MS));
      return sendDesktopAppActivationRequest(input, retryMs - SOCKET_RETRY_MS);
    }
    const { fallbackAddress, userId, request } = input;
    if (fallbackAddress === undefined) throw error;
    return sendDesktopAppActivationRequest({ address: fallbackAddress, userId, request }, 0);
  };
  if (input.address.directory !== null) {
    let stat;
    try {
      stat = await NodeFSP.lstat(input.address.directory);
    } catch (error) {
      if (retryMs > 0 && error instanceof Error && "code" in error && error.code === "ENOENT") {
        return unavailable(error);
      }
      throw error;
    }
    if (
      !stat.isDirectory() ||
      input.userId === undefined ||
      stat.uid !== input.userId ||
      (stat.mode & 0o077) !== 0
    ) {
      throw new Error("The desktop app socket directory is not private or owned by this user.");
    }
  }
  return new Promise((resolve, reject) => {
    const socket = NodeNet.createConnection(input.address.address);
    socket.setEncoding("utf8");
    let buffer = "";
    let settled = false;
    let connected = false;

    const finish = (
      result:
        | { readonly type: "success"; readonly response: DesktopAppControlResponse }
        | { readonly type: "failure"; readonly error: Error },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      if (result.type === "success") resolve(result.response);
      else reject(result.error);
    };

    const timeout = setTimeout(() => {
      finish({
        type: "failure",
        error: new Error("The desktop app did not respond in time."),
      });
    }, CLI_RESPONSE_TIMEOUT_MS);

    socket.once("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify(input.request)}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_RESPONSE_BYTES) {
        finish({ type: "failure", error: new Error("The desktop app response is too large.") });
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.slice(0, newline));
      } catch {
        finish({
          type: "failure",
          error: new Error("The desktop app response is not valid JSON."),
        });
        return;
      }
      if (!isDesktopAppControlResponse(parsed)) {
        finish({ type: "failure", error: new Error("The desktop app response is invalid.") });
        return;
      }
      if (parsed.requestId !== input.request.requestId) {
        finish({
          type: "failure",
          error: new Error("The desktop app response did not match this request."),
        });
        return;
      }
      finish({ type: "success", response: parsed });
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (!settled && !connected && (error.code === "ENOENT" || error.code === "ECONNREFUSED")) {
        settled = true;
        clearTimeout(timeout);
        socket.destroy();
        resolve(unavailable(error));
        return;
      }
      finish({ type: "failure", error });
    });
    socket.once("end", () => {
      finish({ type: "failure", error: new Error("The desktop app closed the connection.") });
    });
  });
}

const appEnvironment = Config.all({
  t3Home: Config.String("T3CODE_HOME").pipe(Config.option, Config.map(Option.getOrUndefined)),
  sshConnection: Config.String("SSH_CONNECTION").pipe(Config.option),
  sshTty: Config.String("SSH_TTY").pipe(Config.option),
});

/** The local desktop app's control socket, plus the dev app's when no T3 home was chosen. */
const resolveControlTarget = Effect.fn("cli.app.resolveControlTarget")(function* (
  baseDirFlag: Option.Option<string>,
) {
  const environment = yield* appEnvironment;
  const hostPlatform = yield* HostProcess.Platform;
  if (Option.isSome(environment.sshConnection) || Option.isSome(environment.sshTty)) {
    return yield* new DesktopAppSshUnsupportedError({});
  }
  if (!isDesktopPlatform(hostPlatform)) {
    return yield* new DesktopAppPlatformUnsupportedError({ platform: hostPlatform });
  }

  const path = yield* Path.Path;
  const configuredBaseDir = Option.getOrUndefined(baseDirFlag) ?? environment.t3Home;
  const baseDir = yield* resolveBaseDir(configuredBaseDir);
  const allowDevFallback = Option.isNone(baseDirFlag) && !environment.t3Home?.trim();
  const userId = yield* HostProcess.UserId;
  const resolveAddress = (stateSubdirectory: "userdata" | "dev") =>
    resolveDesktopAppControlAddress({
      stateDir: path.join(baseDir, stateSubdirectory),
      platform: hostPlatform,
      tempDir: NodeOS.tmpdir(),
      userId,
      joinPath: path.join,
    });
  const random = yield* SecureRandom.SecureRandom;
  return {
    platform: hostPlatform,
    requestId: yield* random.uuidV4(),
    userId,
    address: resolveAddress("userdata"),
    fallbackAddress: allowDevFallback ? resolveAddress("dev") : undefined,
  };
});

const sendControlRequest = (
  target: {
    readonly address: DesktopAppControlAddress;
    readonly fallbackAddress: DesktopAppControlAddress | undefined;
    readonly userId: number | undefined;
  },
  request: DesktopAppControlRequest,
  workspaceRoot: string,
) =>
  Effect.tryPromise({
    try: () =>
      sendDesktopAppActivationRequest({
        address: target.address,
        userId: target.userId,
        ...(target.fallbackAddress === undefined
          ? {}
          : { fallbackAddress: target.fallbackAddress }),
        request,
      }),
    catch: (cause) =>
      new DesktopAppUnreachableError({
        candidateAddresses:
          target.fallbackAddress === undefined
            ? [target.address.address]
            : [target.address.address, target.fallbackAddress.address],
        requestId: request.requestId,
        workspaceRoot,
        cause,
      }),
  });

const runAppCommand = Effect.fn("cli.app")(function* (flags: {
  readonly baseDir: Option.Option<string>;
  readonly workspaceRoot: Option.Option<string>;
}) {
  const target = yield* resolveControlTarget(flags.baseDir);
  const path = yield* Path.Path;
  const rawWorkspaceRoot =
    Option.getOrUndefined(flags.workspaceRoot) ?? (yield* HostProcess.WorkingDirectory);
  const workspaceRoot = path.resolve(yield* expandHomePath(rawWorkspaceRoot));
  const request: DesktopAppActivationRequest = {
    version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
    requestId: target.requestId,
    type: "open-workspace",
    workspaceRoot,
    platform: target.platform,
  };
  const response = yield* sendControlRequest(target, request, workspaceRoot);
  if (!response.ok) {
    return yield* new DesktopAppRequestFailedError({
      code: isDesktopAppActivationErrorCode(response.code) ? response.code : "internal-error",
      requestId: response.requestId,
      workspaceRoot,
      cause: response,
    });
  }

  yield* Console.log(`Opened ${workspaceRoot} in T3 Code.`);
});

export class DesktopDictationUsageError extends Schema.TaggedError<DesktopDictationUsageError>()(
  "DesktopDictationUsageError",
  {},
) {
  override get message(): string {
    return "Use exactly one of --send or --status.";
  }
}

export class DesktopDictationFailedError extends Schema.TaggedError<DesktopDictationFailedError>()(
  "DesktopDictationFailedError",
  { code: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return this.code === "no-recording"
      ? this.detail
      : `T3 Code could not do that (${this.code}): ${this.detail}`;
  }
}

const runDictationCommand = Effect.fn("cli.app.dictation")(function* (flags: {
  readonly baseDir: Option.Option<string>;
  readonly send: boolean;
  readonly status: boolean;
}) {
  if (flags.send === flags.status) return yield* new DesktopDictationUsageError({});
  const target = yield* resolveControlTarget(flags.baseDir);
  const request: DesktopDictationRequest = {
    version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
    requestId: target.requestId,
    type: "dictation",
    action: flags.send ? "send" : "status",
  };
  const response = yield* sendControlRequest(target, request, "dictation");
  if (!response.ok) {
    return yield* new DesktopDictationFailedError({
      code: response.code,
      detail: response.message,
    });
  }
  if (!("dictation" in response)) {
    return yield* new DesktopDictationFailedError({
      code: "invalid-response",
      detail: "The desktop app answered with something else.",
    });
  }
  yield* Console.log(
    request.action === "status" ? encodeDictationStatus(response.dictation) : "Sent the dictation.",
  );
});

const dictationCommand = Command.make("dictation", {
  baseDir: baseDirFlag,
  send: Flag.Boolean("send").pipe(
    Flag.withDescription(
      "Send the recording dictation (the most recently started one). Fails when none records.",
    ),
    Flag.withDefault(false),
  ),
  status: Flag.Boolean("status").pipe(
    Flag.withDescription('Print whether a dictation is recording as JSON: {"recording"}.'),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Send the dictation recording in the running desktop app, without focusing it.",
  ),
  Command.withHandler(runDictationCommand),
);

export const appCommand = Command.make("app", {
  baseDir: baseDirFlag,
  workspaceRoot: Argument.String("path").pipe(
    Argument.withDescription("Project directory. Default: current directory."),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription("Open a project in the running T3 Code desktop app."),
  Command.withHandler(runAppCommand),
  Command.withSubcommands([dictationCommand]),
);
