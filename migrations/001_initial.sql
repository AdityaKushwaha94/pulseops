CREATE TABLE IF NOT EXISTS servers (
  id text PRIMARY KEY,
  name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 80),
  hostname text NOT NULL CHECK (char_length(hostname) BETWEEN 2 AND 253),
  region text NOT NULL DEFAULT 'Unassigned',
  token_hash char(64) NOT NULL UNIQUE,
  enabled boolean NOT NULL DEFAULT true,
  is_demo boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz
);

CREATE INDEX IF NOT EXISTS servers_name_idx ON servers (lower(name));
CREATE INDEX IF NOT EXISTS servers_last_seen_idx ON servers (last_seen DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS metrics (
  id bigint GENERATED ALWAYS AS IDENTITY,
  server_id text NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  recorded_at timestamptz NOT NULL,
  cpu double precision NOT NULL CHECK (cpu BETWEEN 0 AND 100),
  memory double precision NOT NULL CHECK (memory BETWEEN 0 AND 100),
  disk double precision NOT NULL CHECK (disk BETWEEN 0 AND 100),
  memory_total_gb double precision NOT NULL DEFAULT 0,
  disk_total_gb double precision NOT NULL DEFAULT 0,
  load_1m double precision NOT NULL DEFAULT 0,
  uptime_seconds bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (recorded_at, id)
) PARTITION BY RANGE (recorded_at);

CREATE INDEX IF NOT EXISTS metrics_server_time_idx ON metrics (server_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS alerts (
  id text PRIMARY KEY,
  server_id text NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  metric text NOT NULL CHECK (metric IN ('cpu', 'memory', 'disk')),
  value double precision NOT NULL,
  threshold double precision NOT NULL,
  severity text NOT NULL CHECK (severity IN ('warning', 'critical')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  created_at timestamptz NOT NULL DEFAULT now(),
  acknowledged_at timestamptz,
  resolved_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS alerts_one_active_per_server_metric
  ON alerts (server_id, metric) WHERE status IN ('open', 'acknowledged');
CREATE INDEX IF NOT EXISTS alerts_status_created_idx ON alerts (status, created_at DESC);
CREATE INDEX IF NOT EXISTS alerts_server_created_idx ON alerts (server_id, created_at DESC);

CREATE TABLE IF NOT EXISTS settings (
  key text PRIMARY KEY,
  value double precision NOT NULL
);

INSERT INTO settings (key, value) VALUES
  ('cpu', 85), ('memory', 90), ('disk', 90)
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS legacy_imports (
  source_key char(64) PRIMARY KEY,
  imported_at timestamptz NOT NULL DEFAULT now(),
  counts jsonb NOT NULL
);

CREATE OR REPLACE FUNCTION pulseops_maintain_metric_partitions(
  p_future_days integer DEFAULT 3,
  p_retention_days integer DEFAULT 31
) RETURNS void LANGUAGE plpgsql AS $function$
DECLARE
  day_start date;
  partition_name text;
  existing_partition record;
BEGIN
  FOR day_start IN
    SELECT (now() AT TIME ZONE 'UTC')::date + day_offset
    FROM generate_series(-p_retention_days, p_future_days) AS day_offset
  LOOP
    partition_name := 'metrics_' || to_char(day_start, 'YYYYMMDD');
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF metrics FOR VALUES FROM (%L) TO (%L)',
      partition_name,
      day_start::timestamp AT TIME ZONE 'UTC',
      (day_start + 1)::timestamp AT TIME ZONE 'UTC'
    );
  END LOOP;

  FOR existing_partition IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_inherits i ON i.inhrelid = c.oid
    JOIN pg_class parent ON parent.oid = i.inhparent
    WHERE parent.relname = 'metrics' AND c.relname ~ '^metrics_[0-9]{8}$'
  LOOP
    IF to_date(substring(existing_partition.relname FROM 9), 'YYYYMMDD')
       < (now() AT TIME ZONE 'UTC')::date - p_retention_days THEN
      EXECUTE format('DROP TABLE IF EXISTS %I', existing_partition.relname);
    END IF;
  END LOOP;
END;
$function$;

SELECT pulseops_maintain_metric_partitions();
