CREATE TABLE "message_token_projects" (
	"token_id" uuid NOT NULL,
	"project_id" text NOT NULL,
	CONSTRAINT "message_token_projects_token_id_project_id_pk" PRIMARY KEY("token_id","project_id")
);
--> statement-breakpoint
ALTER TABLE "message_tokens" DROP CONSTRAINT "message_tokens_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "message_token_projects" ADD CONSTRAINT "message_token_projects_token_id_message_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."message_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_token_projects" ADD CONSTRAINT "message_token_projects_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- Every token issued so far keeps opening its one project.
INSERT INTO "message_token_projects" ("token_id", "project_id") SELECT "id", "project_id" FROM "message_tokens";--> statement-breakpoint
ALTER TABLE "message_tokens" DROP COLUMN "project_id";