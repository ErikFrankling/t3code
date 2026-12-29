// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- Plain timestamps and timers, shared with React Native; no Effect runtime here.
import type { ActivityEvent } from "@t3tools/contracts/activityLog";

/**
 * Client side of `/api/activity` (the server's activityLog.ts): the shapes a
 * client reports, and a reporter that says which thread has the user's
 * attention. Platforms only supply the HTTP post.
 */
export type ActivityClient = "web" | "desktop" | "mobile";

export type ActivitySender = (event: ActivityEvent) => Promise<void> | void;

const iso = (ms: number) => new Date(ms).toISOString();

/** Reports are best effort: a failed one is dropped, never retried into a queue. */
function sendQuietly(send: ActivitySender, event: ActivityEvent) {
  void Promise.resolve()
    .then(() => send(event))
    .catch(() => undefined);
}

const FOCUS_SETTLE_MS = 5_000;
const FOCUS_BEAT_MS = 60_000;

/**
 * Reports the focused thread once it has stayed for `settleMs`, then every
 * `beatMs`. `focus(null)` is a hidden window or a closed thread.
 */
export class FocusReporter {
  #send: ActivitySender;
  #client: ActivityClient;
  #settleMs: number;
  #beatMs: number;
  #now: () => number;
  #thread: string | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: {
    readonly send: ActivitySender;
    readonly client: ActivityClient;
    readonly settleMs?: number;
    readonly beatMs?: number;
    readonly now?: () => number;
  }) {
    this.#send = options.send;
    this.#client = options.client;
    this.#settleMs = options.settleMs ?? FOCUS_SETTLE_MS;
    this.#beatMs = options.beatMs ?? FOCUS_BEAT_MS;
    this.#now = options.now ?? Date.now;
  }

  focus(threadId: string | null) {
    if (threadId === this.#thread) return;
    this.#thread = threadId;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (threadId) this.#schedule(threadId, this.#settleMs);
  }

  #schedule(threadId: string, delay: number) {
    this.#timer = setTimeout(() => {
      if (this.#thread !== threadId) return;
      sendQuietly(this.#send, {
        kind: "thread.focus",
        threadId,
        client: this.#client,
        at: iso(this.#now()),
      });
      this.#schedule(threadId, this.#beatMs);
    }, delay);
  }
}
