// oxlint-disable effecttsgo/node-builtin-import -- The integration fixture binds the same platform socket or named pipe as the CLI.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { DesktopAppActivationRequest } from "@t3tools/contracts/desktopAppActivation";
import { resolveDesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as CliError from "effect/cli/CliError";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { describe, expect } from "vite-plus/test";

import { runCliWith } from "../binCli.ts";

// Node reads this variable itself, so the test must set the real process environment.
const setProcessEnv = (name: string, value: string) => {
  const previous = process.env[name];
  process.env[name] = value;
  return () => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
};

const runCli = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  runCliWith(args, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
      ),
    ),
  );

const pathExists = (path: string) =>
  Effect.promise(() =>
    NodeFSP.stat(path).then(
      () => true,
      () => false,
    ),
  );

async function startFakeDesktop(input: {
  readonly baseDir: string;
  readonly stateSubdirectory?: "userdata" | "dev";
  readonly platform: NodeJS.Platform;
  readonly userId: number | undefined;
  readonly reply?: (request: DesktopAppActivationRequest) => unknown;
}) {
  const target = resolveDesktopAppControlAddress({
    stateDir: NodePath.join(input.baseDir, input.stateSubdirectory ?? "userdata"),
    platform: input.platform,
    tempDir: NodeOS.tmpdir(),
    userId: input.userId,
    joinPath: NodePath.join,
  });
  if (target.directory !== null) {
    await NodeFSP.mkdir(target.directory, { recursive: true, mode: 0o700 });
    await NodeFSP.unlink(target.address).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }

  const received: DesktopAppActivationRequest[] = [];
  const server = NodeNet.createServer((socket) => {
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const request = JSON.parse(buffer.slice(0, newline)) as DesktopAppActivationRequest;
      received.push(request);
      const response = input.reply
        ? input.reply(request)
        : {
            version: 1,
            requestId: request.requestId,
            ok: true,
            projectId: "project-1",
            threadId: `thread-${received.length}`,
          };
      socket.end(`${JSON.stringify(response)}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(target.address, resolve);
  });

  return {
    directory: target.directory,
    received,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (target.directory !== null) {
        await NodeFSP.unlink(target.address).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    },
  };
}

const fakeDesktop = Effect.fn(function* (
  input: Omit<Parameters<typeof startFakeDesktop>[0], "platform" | "userId">,
) {
  const platform = yield* HostProcess.Platform;
  const userId = yield* HostProcess.UserId;
  return yield* Effect.acquireRelease(
    Effect.promise(() => startFakeDesktop({ ...input, platform, userId })),
    (server) => Effect.promise(() => server.close()),
  );
});

const withTempDirectory = <A, E, R>(
  prefix: string,
  use: (root: string) => Effect.Effect<A, E, R>,
  tempDir = NodeOS.tmpdir(),
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(tempDir, prefix))),
    use,
    (root) => Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
  );

describe("t3 server command safety", () => {
  it.effect("rejects unknown command words without creating a home or project", () =>
    withTempDirectory("t3-cli-unknown-", (root) =>
      Effect.gen(function* () {
        const baseDir = NodePath.join(root, "home");
        for (const word of [
          "account",
          "login",
          "clients",
          "conenct",
          "package.json",
          "C:new-project",
        ]) {
          const error = yield* runCli([word, "--base-dir", baseDir]).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.flip,
          );
          expect(String(error)).toContain(`Unknown command "${word}"`);
          expect(yield* pathExists(word)).toBe(word === "package.json");
          expect(yield* pathExists(baseDir)).toBe(false);
        }
      }),
    ),
  );
});

describe("t3 app", () => {
  it.live.each(["permissions", "owner", "symlink", "missing owner"] as const)(
    "rejects unsafe %s on the socket directory before sending",
    (unsafe) =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        yield* withTempDirectory(
          "t3-app-unsafe-",
          (root) =>
            Effect.gen(function* () {
              yield* Effect.acquireRelease(
                Effect.sync(() => setProcessEnv("TMPDIR", root)),
                (restore) => Effect.sync(restore),
              );
              const baseDir = NodePath.join(root, ".t3");
              const userId = yield* HostProcess.UserId;
              assert(userId !== undefined);
              const expectedUserId =
                unsafe === "missing owner" ? undefined : unsafe === "owner" ? userId + 1 : userId;
              const desktop = yield* fakeDesktop({ baseDir }).pipe(
                Effect.provideService(HostProcess.UserId, expectedUserId),
              );
              const directory = desktop.directory;
              assert(directory !== null);
              if (unsafe === "permissions") {
                yield* Effect.promise(() => NodeFSP.chmod(directory, 0o755));
              } else if (unsafe === "symlink") {
                const moved = NodePath.join(root, "moved");
                yield* Effect.promise(() => NodeFSP.rename(directory, moved));
                yield* Effect.promise(() => NodeFSP.symlink(moved, directory));
              }
              const result = yield* runCli(["app"]).pipe(
                Effect.provideService(HostProcess.HomeDirectory, root),
                Effect.provideService(HostProcess.UserId, expectedUserId),
                Effect.result,
              );
              expect(desktop.received).toEqual([]);
              expect(result).toMatchObject({
                _tag: "Failure",
                failure: { _tag: "DesktopAppUnreachableError" },
              });
              // The directory problem keeps its cause in the report, not only "start the desktop app".
              assert(result._tag === "Failure");
              expect(CliError.getUserMessage(result.failure)).toBeUndefined();
            }).pipe(Effect.scoped),
          "/tmp",
        );
      }),
  );

  it.effect("uses T3CODE_HOME or --base-dir and sends the default or explicit path", () =>
    withTempDirectory("t3-app-command-test-", (root) =>
      Effect.gen(function* () {
        const baseDir = NodePath.join(root, "t3-home");
        const explicitPath = NodePath.join(root, "project");
        const platform = yield* HostProcess.Platform;
        const workingDirectory = yield* HostProcess.WorkingDirectory;
        const desktop = yield* fakeDesktop({ baseDir });

        yield* runCli(["app"], { T3CODE_HOME: baseDir });
        yield* runCli(["app", explicitPath, "--base-dir", baseDir]);

        expect(desktop.received.map((request) => request.workspaceRoot)).toEqual([
          workingDirectory,
          explicitPath,
        ]);
        expect(desktop.received.every((request) => request.platform === platform)).toBe(true);
      }).pipe(Effect.scoped),
    ),
  );
});

describe("t3 app speak-reply", () => {
  const status = {
    open: true,
    threadId: "thread-1",
    phase: "recording",
    recording: true,
    heard: false,
  };
  const speakReplyDesktop = (baseDir: string) =>
    fakeDesktop({
      baseDir,
      reply: (request) => {
        const speak = request as unknown as { requestId: string; action: string };
        return { version: 1, requestId: speak.requestId, ok: true, action: speak.action, status };
      },
    });

  it.effect("opens with the message, then sends, cancels and reports status", () =>
    withTempDirectory("t3-speak-reply-test-", (root) =>
      Effect.gen(function* () {
        const baseDir = NodePath.join(root, "t3-home");
        const desktop = yield* speakReplyDesktop(baseDir);
        const textFile = NodePath.join(root, "line.txt");
        yield* Effect.promise(() => NodeFSP.writeFile(textFile, "  Approve the deploy?\n"));
        const env = { T3CODE_HOME: baseDir };

        yield* runCli(
          [
            "app",
            "speak-reply",
            "--thread",
            "thread-1",
            "--text",
            "Look at these",
            "--queued-at",
            "1700000000123",
          ],
          env,
        );
        yield* runCli(["app", "speak-reply", "--thread", "thread-1", "--text-file", textFile], env);
        yield* runCli(["app", "speak-reply", "--send"], env);
        yield* runCli(["app", "speak-reply", "--cancel"], env);
        yield* runCli(["app", "speak-reply", "--status"], env);

        expect(
          desktop.received.map((request) => {
            const {
              requestId: _requestId,
              version: _version,
              ...rest
            } = request as unknown as Record<string, unknown>;
            return rest;
          }),
        ).toEqual([
          {
            type: "speak-reply",
            action: "open",
            threadId: "thread-1",
            text: "Look at these",
            queuedAt: 1700000000123,
          },
          {
            type: "speak-reply",
            action: "open",
            threadId: "thread-1",
            text: "Approve the deploy?",
          },
          { type: "speak-reply", action: "send" },
          { type: "speak-reply", action: "cancel" },
          { type: "speak-reply", action: "status" },
        ]);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("rejects ambiguous use before contacting the desktop app", () =>
    withTempDirectory("t3-speak-reply-usage-", (root) =>
      Effect.gen(function* () {
        const baseDir = NodePath.join(root, "t3-home");
        const desktop = yield* speakReplyDesktop(baseDir);
        const env = { T3CODE_HOME: baseDir };
        for (const args of [
          [],
          ["--send", "--cancel"],
          ["--thread", "thread-1"],
          ["--thread", "thread-1", "--text", "   "],
        ]) {
          const error = yield* runCli(["app", "speak-reply", ...args], env).pipe(Effect.flip);
          expect(error).toMatchObject({ _tag: "DesktopSpeakReplyUsageError" });
        }
        expect(desktop.received).toHaveLength(0);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("fails clearly when no desktop app is running or no window is open", () =>
    withTempDirectory("t3-speak-reply-none-", (root) =>
      Effect.gen(function* () {
        const baseDir = NodePath.join(root, "t3-home");
        const unreachable = yield* runCli(["app", "speak-reply", "--send"], {
          T3CODE_HOME: baseDir,
        }).pipe(Effect.flip);
        expect(unreachable).toMatchObject({ _tag: "DesktopAppUnreachableError" });

        yield* fakeDesktop({
          baseDir,
          reply: (request) => ({
            version: 1,
            requestId: request.requestId,
            ok: false,
            code: "no-speak-reply-window",
            message: "No speak-reply window is open.",
          }),
        });
        const closed = yield* runCli(["app", "speak-reply", "--send"], {
          T3CODE_HOME: baseDir,
        }).pipe(Effect.flip);
        expect(closed).toMatchObject({
          _tag: "DesktopSpeakReplyFailedError",
          code: "no-speak-reply-window",
        });
      }).pipe(Effect.scoped),
    ),
  );
});

describe("t3 app dictation", () => {
  it.effect("sends the recording dictation and reports status", () =>
    withTempDirectory("t3-dictation-test-", (root) =>
      Effect.gen(function* () {
        const baseDir = NodePath.join(root, "t3-home");
        const desktop = yield* fakeDesktop({
          baseDir,
          reply: (request) => {
            const dictation = request as unknown as { requestId: string; action: string };
            return {
              version: 1,
              requestId: dictation.requestId,
              ok: true,
              action: dictation.action,
              dictation: { recording: true },
            };
          },
        });
        const env = { T3CODE_HOME: baseDir };
        yield* runCli(["app", "dictation", "--send"], env);
        yield* runCli(["app", "dictation", "--status"], env);
        expect(
          desktop.received.map((request) => {
            const {
              requestId: _requestId,
              version: _version,
              ...rest
            } = request as unknown as Record<string, unknown>;
            return rest;
          }),
        ).toEqual([
          { type: "dictation", action: "send" },
          { type: "dictation", action: "status" },
        ]);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("needs exactly one of --send or --status", () =>
    withTempDirectory("t3-dictation-usage-", (root) =>
      Effect.gen(function* () {
        const baseDir = NodePath.join(root, "t3-home");
        const desktop = yield* fakeDesktop({ baseDir });
        const env = { T3CODE_HOME: baseDir };
        for (const args of [[], ["--send", "--status"]]) {
          const error = yield* runCli(["app", "dictation", ...args], env).pipe(Effect.flip);
          expect(error).toMatchObject({ _tag: "DesktopDictationUsageError" });
        }
        expect(desktop.received).toHaveLength(0);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("fails when no desktop app runs or nothing records", () =>
    withTempDirectory("t3-dictation-none-", (root) =>
      Effect.gen(function* () {
        const baseDir = NodePath.join(root, "t3-home");
        const unreachable = yield* runCli(["app", "dictation", "--send"], {
          T3CODE_HOME: baseDir,
        }).pipe(Effect.flip);
        expect(unreachable).toMatchObject({ _tag: "DesktopAppUnreachableError" });

        yield* fakeDesktop({
          baseDir,
          reply: (request) => ({
            version: 1,
            requestId: request.requestId,
            ok: false,
            code: "no-recording",
            message: "No dictation is recording.",
          }),
        });
        const idle = yield* runCli(["app", "dictation", "--send"], {
          T3CODE_HOME: baseDir,
        }).pipe(Effect.flip);
        expect(idle).toMatchObject({ _tag: "DesktopDictationFailedError", code: "no-recording" });
        expect(idle.message).toBe("No dictation is recording.");
      }).pipe(Effect.scoped),
    ),
  );
});
