CREATE TABLE "private_note_revisions" (
	"note_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"body" text NOT NULL,
	"extra" text NOT NULL,
	"changed_at" bigint NOT NULL,
	CONSTRAINT "private_note_revisions_note_id_version_pk" PRIMARY KEY("note_id","version")
);
--> statement-breakpoint
CREATE TABLE "private_notes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text,
	"body" text,
	"extra" text,
	"created" text,
	"changed_at" bigint,
	"pinned" boolean DEFAULT false NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"version" integer NOT NULL,
	"rev" text NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "private_notes_tombstone" CHECK (CASE WHEN "private_notes"."deleted_at" IS NULL
      THEN "private_notes"."name" IS NOT NULL AND "private_notes"."body" IS NOT NULL AND "private_notes"."extra" IS NOT NULL AND "private_notes"."changed_at" IS NOT NULL
      ELSE "private_notes"."name" IS NULL AND "private_notes"."body" IS NULL AND "private_notes"."extra" IS NULL AND "private_notes"."created" IS NULL AND "private_notes"."changed_at" IS NULL
        AND NOT "private_notes"."pinned" AND NOT "private_notes"."archived" END)
);
--> statement-breakpoint
ALTER TABLE "private_note_revisions" ADD CONSTRAINT "private_note_revisions_note_id_private_notes_id_fk" FOREIGN KEY ("note_id") REFERENCES "public"."private_notes"("id") ON DELETE cascade ON UPDATE no action;