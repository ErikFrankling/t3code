import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { recordActivity } from "./activityLog.ts";
import { runMigrations } from "./persistence/Migrations.ts";

type Row = {
  readonly kind: string;
  readonly thread_id: string;
  readonly message_id: string;
  readonly client: string;
  readonly started_at: string;
  readonly ended_at: string;
  readonly seconds: number;
};

it.effect("stores a thread's focus once per beat", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    const beat = {
      kind: "thread.focus" as const,
      threadId: "thread-b",
      client: "desktop",
      at: "2026-10-23T12:00:00Z",
    };
    assert.isTrue(yield* recordActivity(beat));
    assert.isTrue(yield* recordActivity(beat), "a retry is accepted");
    assert.isFalse(
      yield* recordActivity({ ...beat, at: "not a time, but long enough" }),
      "an unusable time is refused",
    );

    const rows = yield* sql<Row>`SELECT * FROM activity_log ORDER BY started_at`;
    assert.deepStrictEqual(
      rows.map((r) => [r.kind, r.thread_id, r.message_id, r.client, r.started_at, r.seconds]),
      [["thread.focus", "thread-b", "", "desktop", "2026-10-23T12:00:00.000Z", 0]],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
