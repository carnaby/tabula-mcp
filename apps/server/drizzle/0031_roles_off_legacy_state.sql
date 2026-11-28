-- Roles are on by default (0030), but a project that already has a state file the roles cannot map to an agent
-- (anything but docs/handoff/<agent>.md, or <project>-agent.md without any docs/agents/ file) keeps the plain
-- digest until its author switches roles on in the web UI. The global project never has roles.
UPDATE "projects" p SET "roles_enabled" = false
WHERE p."id" <> 'global' AND EXISTS (
  SELECT 1 FROM "project_files" s
  WHERE s."project_id" = p."id" AND s."deleted_at" IS NULL AND s."is_state"
    AND NOT (
      s."path" ~ '^docs/handoff/[^/]+\.md$' AND (
        EXISTS (SELECT 1 FROM "project_files" a WHERE a."project_id" = p."id" AND a."deleted_at" IS NULL
                AND a."path" = 'docs/agents/' || substring(s."path" from 14))
        OR (s."path" = 'docs/handoff/' || p."id" || '-agent.md'
            AND NOT EXISTS (SELECT 1 FROM "project_files" a WHERE a."project_id" = p."id" AND a."deleted_at" IS NULL
                            AND a."path" ~ '^docs/agents/[^/]+\.md$'))
      )
    )
);
