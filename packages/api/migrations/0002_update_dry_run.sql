-- Distinguish dry-run previews that run through the update endpoints.
ALTER TABLE updates ADD COLUMN dry_run INTEGER NOT NULL DEFAULT 0;
