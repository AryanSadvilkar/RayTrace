-- Structured external-service access evidence (GitHub relay, PR creation, etc.).
-- Never stores credentials or secrets. Added in schema version 8.
CREATE TABLE external_access_events (
 id TEXT NOT NULL PRIMARY KEY,
 sandbox_id TEXT NOT NULL,
 session_id TEXT,
 service TEXT NOT NULL,
 operation TEXT NOT NULL,
 repo TEXT,
 refs_json TEXT CHECK (refs_json IS NULL OR json_valid(refs_json)),
 allowed INTEGER NOT NULL CHECK (allowed IN (0, 1)),
 reason TEXT,
 pr_url TEXT,
 http_status INTEGER,
 occurred_at_ms INTEGER NOT NULL CHECK (typeof(occurred_at_ms) = 'integer'),
 metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json))
);
CREATE INDEX external_access_sandbox_time ON external_access_events(sandbox_id, occurred_at_ms DESC);
CREATE INDEX external_access_time ON external_access_events(occurred_at_ms DESC);
