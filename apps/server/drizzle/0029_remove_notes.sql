INSERT INTO "thoughts" ("id", "title", "body", "tags", "pinned", "archived", "slug", "source", "edited_by", "edited_by_model", "version", "created_at", "updated_at")
SELECT "id", "title",
  CASE WHEN "summary" = '' THEN "body" WHEN "body" = '' THEN "summary" ELSE "summary" || E'\n\n' || "body" END,
  "tags", "pinned", false, NULL, 'human', 'human', NULL, 1, "created_at", "updated_at"
FROM "notes";--> statement-breakpoint
UPDATE "projects" SET "description" = 'Rules that apply to every project.' WHERE "id" = 'global' AND "description" = 'Rules and notes that apply to every project.';--> statement-breakpoint
DROP TABLE "notes" CASCADE;
