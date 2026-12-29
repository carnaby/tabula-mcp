ALTER TYPE "public"."message_status" ADD VALUE 'approved' BEFORE 'done';--> statement-breakpoint
ALTER TYPE "public"."webauthn_purpose" ADD VALUE 'approve';--> statement-breakpoint
ALTER TYPE "public"."webauthn_purpose" ADD VALUE 'add';--> statement-breakpoint
ALTER TABLE "message_events" ADD COLUMN "passkey_name" text;--> statement-breakpoint
ALTER TABLE "message_events" ADD COLUMN "passkey_credential_id" text;--> statement-breakpoint
ALTER TABLE "webauthn_challenges" ADD COLUMN "binding_sha256" text;--> statement-breakpoint
ALTER TABLE "message_events" ADD CONSTRAINT "message_events_approval" CHECK ((coalesce("message_events"."to_status"::text, '') = 'approved') = ("message_events"."passkey_name" IS NOT NULL) AND ("message_events"."passkey_name" IS NULL) = ("message_events"."passkey_credential_id" IS NULL) AND ("message_events"."passkey_name" IS NULL OR "message_events"."source"::text = 'human'));--> statement-breakpoint
ALTER TABLE "webauthn_challenges" ADD CONSTRAINT "webauthn_challenges_binding" CHECK (("webauthn_challenges"."purpose"::text IN ('approve', 'add')) = ("webauthn_challenges"."binding_sha256" IS NOT NULL));