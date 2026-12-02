-- Conversations whose first prompt never produced a result event have no session ID. Each gets a fresh one, so its next prompt starts a session under that ID.
UPDATE "conversations" SET "session_id" = gen_random_uuid()::text WHERE "session_id" IS NULL;--> statement-breakpoint
ALTER TABLE "conversations" ALTER COLUMN "session_id" SET NOT NULL;
