import type { ActivityEvent } from "@t3tools/contracts/activityLog";
import { FocusReporter } from "@t3tools/client-runtime/activity-log";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";

import { environmentFetch } from "../../lib/environmentFetch";

/** Attention reports to the environment's `/api/activity`. */
let connection: PreparedConnection | null = null;

export function setActivityConnection(next: PreparedConnection | null) {
  connection = next;
}

const send = async (event: ActivityEvent) => {
  if (!connection) return;
  await environmentFetch(connection, "/api/activity", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(event),
  });
};

export const focusReporter = new FocusReporter({ client: "mobile", send });
