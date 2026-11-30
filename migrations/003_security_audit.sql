CREATE TABLE IF NOT EXISTS audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id text REFERENCES organizations(id) ON DELETE SET NULL,
  actor_user_id text REFERENCES users(id) ON DELETE SET NULL,
  actor_email text,
  target_user_id text,
  target_email text,
  event_type text NOT NULL CHECK (char_length(event_type) BETWEEN 1 AND 100),
  subject_hash char(64),
  request_id varchar(100),
  source_ip varchar(64),
  user_agent varchar(512),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_events_organization_time_idx
  ON audit_events (organization_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS audit_events_actor_time_idx
  ON audit_events (actor_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_events_created_time_idx
  ON audit_events (created_at);
