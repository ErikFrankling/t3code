import type { ActivityEvent } from "@t3tools/contracts/activityLog";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Appends one client-reported event to `activity_log` (migration 068).
 * Returns false for an event with an unusable time; a repeat of an event
 * already stored is accepted and ignored.
 */
export const recordActivity = Effect.fn("ActivityLog.record")(function* (event: ActivityEvent) {
  const sql = yield* SqlClient.SqlClient;
  const time = DateTime.make(event.at);
  if (Option.isNone(time)) return false;
  // T3's own timestamp format, so the columns sort as text.
  const at = DateTime.formatIso(time.value);
  yield* sql`
    INSERT OR IGNORE INTO activity_log (kind, thread_id, client, started_at, ended_at)
    VALUES (${event.kind}, ${event.threadId}, ${event.client}, ${at}, ${at})
  `;
  return true;
});
