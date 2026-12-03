-- Every table has a primary key and is logged so streaming replication (CM-70) can copy it.

CREATE TABLE parents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Case-insensitive, so "A@x" after "a@x" is a duplicate account (CM-15 answers 409).
CREATE UNIQUE INDEX parents_email_key ON parents (lower(email));

CREATE TABLE children (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL REFERENCES parents ON DELETE CASCADE,
  name text NOT NULL CHECK (name <> ''),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX children_parent_id ON children (parent_id);

CREATE TABLE devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  child_id uuid NOT NULL UNIQUE REFERENCES children ON DELETE CASCADE,
  external_id text NOT NULL UNIQUE,
  -- Repo-relative path of the Arduino Cloud export that gps-cloud replays (D-1).
  export_file text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE areas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  child_id uuid NOT NULL REFERENCES children ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  active boolean NOT NULL DEFAULT true,
  kind text NOT NULL CHECK (kind IN ('circle', 'quad')),
  center_lat double precision CHECK (center_lat BETWEEN -90 AND 90),
  center_lon double precision CHECK (center_lon BETWEEN -180 AND 180),
  radius_m double precision CHECK (radius_m BETWEEN 10 AND 5000),
  quad_lat double precision[],
  quad_lon double precision[],
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (child_id, version),
  UNIQUE (id, child_id),
  -- coalesce: a NULL check result would pass, so a quad without points must count as false.
  CHECK (coalesce(CASE kind
    WHEN 'circle' THEN center_lat IS NOT NULL AND center_lon IS NOT NULL AND radius_m IS NOT NULL
      AND quad_lat IS NULL AND quad_lon IS NULL
    ELSE center_lat IS NULL AND center_lon IS NULL AND radius_m IS NULL
      -- array_lower: a '[0:3]' array has 4 elements but quad_lat[4] is NULL for code that reads 1..4.
      AND array_lower(quad_lat, 1) = 1 AND array_length(quad_lat, 1) = 4 AND array_length(array_remove(quad_lat, NULL), 1) = 4
      AND array_lower(quad_lon, 1) = 1 AND array_length(quad_lon, 1) = 4 AND array_length(array_remove(quad_lon, NULL), 1) = 4
      AND -90 <= ALL (quad_lat) AND 90 >= ALL (quad_lat)
      AND -180 <= ALL (quad_lon) AND 180 >= ALL (quad_lon)
  END, false))
);
CREATE UNIQUE INDEX areas_one_active ON areas (child_id) WHERE active;

CREATE TABLE monitoring_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  child_id uuid NOT NULL REFERENCES children ON DELETE CASCADE,
  started_at timestamptz NOT NULL DEFAULT now(),
  stopped_at timestamptz CHECK (stopped_at >= started_at),
  UNIQUE (id, child_id)
);
CREATE UNIQUE INDEX monitoring_sessions_one_open ON monitoring_sessions (child_id) WHERE stopped_at IS NULL;

-- Keyed by child, not device, so relinking a device never moves old positions to another child (F-9).
-- Only validated fixes land here; a rejected fix becomes an UNKNOWN decision (CM-63).
CREATE TABLE location_fixes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  child_id uuid NOT NULL REFERENCES children ON DELETE CASCADE,
  lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lon double precision NOT NULL CHECK (lon BETWEEN -180 AND 180),
  recorded_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (child_id, recorded_at),
  UNIQUE (id, child_id)
);

-- Composite foreign keys keep the session, area and fix of a decision on the same child (F-9).
CREATE TABLE decisions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  child_id uuid NOT NULL,
  session_id uuid NOT NULL,
  area_id uuid,
  fix_id bigint,
  result text NOT NULL CHECK (result IN ('INSIDE', 'OUTSIDE', 'UNKNOWN')),
  vote_a text CHECK (vote_a IN ('INSIDE', 'OUTSIDE', 'TIMEOUT', 'INVALID', 'ISOLATED')),
  vote_b text CHECK (vote_b IN ('INSIDE', 'OUTSIDE', 'TIMEOUT', 'INVALID', 'ISOLATED')),
  vote_c text CHECK (vote_c IN ('INSIDE', 'OUTSIDE', 'TIMEOUT', 'INVALID', 'ISOLATED')),
  reason text,
  latency_ms integer NOT NULL CHECK (latency_ms >= 0),
  lease_token bigint NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, session_id),
  FOREIGN KEY (session_id, child_id) REFERENCES monitoring_sessions (id, child_id) ON DELETE CASCADE,
  FOREIGN KEY (area_id, child_id) REFERENCES areas (id, child_id) ON DELETE CASCADE,
  FOREIGN KEY (fix_id, child_id) REFERENCES location_fixes (id, child_id) ON DELETE CASCADE,
  -- SAF-1 last line of defence: INSIDE/OUTSIDE needs a fix, an area and a 2-of-3 majority.
  CHECK (result = 'UNKNOWN' OR (fix_id IS NOT NULL AND area_id IS NOT NULL
    AND (vote_a IS NOT DISTINCT FROM result)::int
      + (vote_b IS NOT DISTINCT FROM result)::int
      + (vote_c IS NOT DISTINCT FROM result)::int >= 2))
);
CREATE INDEX decisions_child_latest ON decisions (child_id, decided_at DESC);

CREATE TABLE alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  child_id uuid NOT NULL,
  session_id uuid NOT NULL,
  decision_id bigint,
  type text NOT NULL CHECK (type IN ('OUT_OF_AREA', 'SIGNAL_LOST', 'MONITORING_FAULT')),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DELIVERED', 'ACKED', 'CANCELLED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  acked_at timestamptz,
  -- The episode ends (child back inside, signal back) when this is set; ack alone does not end it.
  closed_at timestamptz,
  FOREIGN KEY (session_id, child_id) REFERENCES monitoring_sessions (id, child_id) ON DELETE CASCADE,
  -- Same session, not only same child, so history never pins an alert on an old session's decision.
  FOREIGN KEY (decision_id, session_id) REFERENCES decisions (id, session_id) ON DELETE CASCADE,
  CHECK (status <> 'ACKED' OR acked_at IS NOT NULL),
  CHECK (status NOT IN ('DELIVERED', 'ACKED') OR delivered_at IS NOT NULL)
);
-- D-2: one alert per episode. Scoped to the session, so an episode left open when monitoring
-- stopped cannot suppress the alert of the next session.
CREATE UNIQUE INDEX alerts_one_open_episode ON alerts (session_id, type) WHERE closed_at IS NULL AND status <> 'CANCELLED';
CREATE INDEX alerts_pending ON alerts (next_attempt_at) WHERE status = 'PENDING';

CREATE TABLE checker_faults (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  checker text NOT NULL CHECK (checker IN ('A', 'B', 'C')),
  kind text NOT NULL,
  decision_id bigint REFERENCES decisions ON DELETE SET NULL,
  detail text,
  occurred_at timestamptz NOT NULL DEFAULT now()
);

-- A takeover must take a new token from this sequence, so a worker holding an old lease
-- carries a smaller token and its writes can be refused (FT-2).
CREATE SEQUENCE worker_lease_token_seq;
CREATE TABLE worker_leases (
  child_id uuid PRIMARY KEY REFERENCES children ON DELETE CASCADE,
  worker_id text NOT NULL,
  token bigint NOT NULL DEFAULT nextval('worker_lease_token_seq'),
  expires_at timestamptz NOT NULL
);

CREATE TABLE heartbeats (
  component text PRIMARY KEY,
  beat_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  parent_id uuid REFERENCES parents ON DELETE SET NULL,
  action text NOT NULL,
  -- No foreign key: a denied request may name another parent's child or one that does not exist.
  child_id uuid,
  ip text,
  detail jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
