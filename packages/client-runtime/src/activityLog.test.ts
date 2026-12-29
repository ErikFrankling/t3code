// oxlint-disable effecttsgo/global-date -- Plain timestamps, shared with React Native; no Effect runtime here.
import type { ActivityEvent } from "@t3tools/contracts/activityLog";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { FocusReporter } from "./activityLog.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("FocusReporter", () => {
  it("counts a thread only after it stays, then beats while it stays", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-23T10:00:00.000Z"));
    const sent: ActivityEvent[] = [];
    const reporter = new FocusReporter({ client: "web", send: (event) => void sent.push(event) });

    reporter.focus("a");
    await vi.advanceTimersByTimeAsync(3_000);
    reporter.focus("b");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sent, "skimming past a thread is not focus").toEqual([]);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(sent.map((e) => e.kind === "thread.focus" && e.threadId)).toEqual(["b"]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toHaveLength(3);

    reporter.focus(null);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent, "a hidden window stops the beat").toHaveLength(3);
  });
});
