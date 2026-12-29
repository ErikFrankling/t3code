import type { ActivityEvent } from "@t3tools/contracts/activityLog";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FocusReporter, type ActivityClient } from "@t3tools/client-runtime/activity-log";

import { isElectron } from "../../env";
import { environmentFetch } from "./environmentFetch";

const client: ActivityClient = isElectron ? "desktop" : "web";

let environment: EnvironmentId | null = null;

const send = async (event: ActivityEvent) => {
  if (!environment) return;
  await environmentFetch(environment, "/api/activity", event, 10_000);
};

const focusReporter = new FocusReporter({ client, send });
let focusedThread: string | null = null;

// Attention needs the window in front: a hidden tab or another app is not focus.
const syncFocus = () =>
  focusReporter.focus(
    typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus()
      ? focusedThread
      : null,
  );

if (typeof window !== "undefined") {
  document.addEventListener("visibilitychange", syncFocus);
  window.addEventListener("focus", syncFocus);
  window.addEventListener("blur", syncFocus);
}

/** The thread the user is looking at, or null when none is open. */
export function setFocusedThread(environmentId: EnvironmentId, threadId: string | null) {
  environment = environmentId;
  focusedThread = threadId;
  syncFocus();
}
