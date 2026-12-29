import * as Schema from "effect/Schema";

const Iso = Schema.String.check(Schema.isMinLength(20), Schema.isMaxLength(40));
const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));

/**
 * Which thread has the user's attention, kept for Erik's Time tracker
 * (`time-collect` reads the table).
 */
export const ActivityEvent = Schema.Struct({
  kind: Schema.Literal("thread.focus"),
  threadId: Id,
  client: Schema.String.check(Schema.isMaxLength(32)),
  at: Iso,
});
export type ActivityEvent = typeof ActivityEvent.Type;
