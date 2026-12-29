-- Permissions the previous version gave belong to no session: whoever had the address could use them.
DELETE FROM "passkey_registrations" WHERE "kind" = 'add';--> statement-breakpoint
ALTER TABLE "passkey_registrations" ADD COLUMN "session_id" uuid;--> statement-breakpoint
ALTER TABLE "passkey_registrations" ADD CONSTRAINT "passkey_registrations_session_id_ui_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."ui_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "passkey_registrations" ADD CONSTRAINT "passkey_registrations_session" CHECK (("passkey_registrations"."kind"::text = 'add') = ("passkey_registrations"."session_id" IS NOT NULL));