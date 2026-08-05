-- ============================================================
-- KSPBD Fault Localization System — Initial Schema
-- Migration 001 — run automatically on backend startup
-- ============================================================

-- ----------------------------------------------------------------
-- Registry tables (loaded from CSV seed)
-- ----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS feeders (
  feeder_id    TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  substation_id TEXT NOT NULL,
  lat          DOUBLE PRECISION,
  lon          DOUBLE PRECISION
);

CREATE TABLE IF NOT EXISTS distribution_transformers (
  dt_id            TEXT PRIMARY KEY,
  feeder_id        TEXT NOT NULL REFERENCES feeders(feeder_id),
  lat              DOUBLE PRECISION NOT NULL,
  lon              DOUBLE PRECISION NOT NULL,
  capacity_kva     INT,
  households_served INT DEFAULT 0
);

CREATE TABLE IF NOT EXISTS poles (
  pole_id        TEXT PRIMARY KEY,
  lat            DOUBLE PRECISION NOT NULL,
  lon            DOUBLE PRECISION NOT NULL,
  feeder_id      TEXT NOT NULL,
  dt_id          TEXT NOT NULL REFERENCES distribution_transformers(dt_id),
  seq_on_line    INT,
  parent_pole_id TEXT,           -- NULL means direct child of DT (or inferred, or root)
  pole_type      TEXT,
  ward           TEXT,
  pincode        TEXT,
  device_id      TEXT            -- NULL if no device fitted (~9% of fleet)
);

CREATE INDEX IF NOT EXISTS idx_poles_dt       ON poles(dt_id);
CREATE INDEX IF NOT EXISTS idx_poles_feeder   ON poles(feeder_id);
CREATE INDEX IF NOT EXISTS idx_poles_device   ON poles(device_id) WHERE device_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_poles_parent   ON poles(parent_pole_id) WHERE parent_pole_id IS NOT NULL;

-- ----------------------------------------------------------------
-- Topology (built by TopologyService, persisted for fast reads)
-- ----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS topology_edges (
  id             SERIAL PRIMARY KEY,
  dt_id          TEXT NOT NULL,
  feeder_id      TEXT NOT NULL,
  parent_id      TEXT,           -- NULL = parent is the DT root itself
  child_pole_id  TEXT NOT NULL REFERENCES poles(pole_id),
  edge_type      TEXT NOT NULL CHECK (edge_type IN ('known','inferred')),
  confidence     DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  distance_m     DOUBLE PRECISION,
  UNIQUE (dt_id, child_pole_id)
);

CREATE INDEX IF NOT EXISTS idx_topo_dt     ON topology_edges(dt_id);
CREATE INDEX IF NOT EXISTS idx_topo_parent ON topology_edges(parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_topo_child  ON topology_edges(child_pole_id);

-- Store ground truth topology for DTs where we hid parent_pole_id during inference
-- Used for measuring inference accuracy
CREATE TABLE IF NOT EXISTS topology_ground_truth (
  dt_id          TEXT NOT NULL,
  child_pole_id  TEXT NOT NULL REFERENCES poles(pole_id),
  true_parent_id TEXT,           -- NULL = direct child of DT
  PRIMARY KEY (dt_id, child_pole_id)
);

-- ----------------------------------------------------------------
-- Telemetry: raw events + current pole status
-- ----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS pole_events (
  id           BIGSERIAL PRIMARY KEY,
  device_id    TEXT NOT NULL,
  pole_id      TEXT NOT NULL,
  event        TEXT NOT NULL CHECK (event IN ('heartbeat','power_lost','power_restored','boot')),
  energized    BOOLEAN,
  ts           TIMESTAMPTZ,
  seq          BIGINT NOT NULL,
  battery_mv   INT,
  rssi         INT,
  fw           TEXT,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (device_id, seq)      -- dedup key
);

CREATE INDEX IF NOT EXISTS idx_events_device_seq  ON pole_events(device_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_pole_recv   ON pole_events(pole_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_received    ON pole_events(received_at DESC);

-- Materialised current state — updated on every accepted event
CREATE TABLE IF NOT EXISTS pole_status (
  pole_id            TEXT PRIMARY KEY,
  device_id          TEXT,
  energized          BOOLEAN,             -- NULL = unknown (no device / not yet seen)
  last_seq           BIGINT NOT NULL DEFAULT 0,
  last_heartbeat_at  TIMESTAMPTZ,
  last_event         TEXT,
  fw                 TEXT,
  dark_detected_by   TEXT CHECK (dark_detected_by IN ('event','timeout','none')),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_status_dark ON pole_status(energized) WHERE energized = false;
CREATE INDEX IF NOT EXISTS idx_status_hb   ON pole_status(last_heartbeat_at);

-- ----------------------------------------------------------------
-- Incidents / Fault tickets
-- ----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS incidents (
  id                    TEXT PRIMARY KEY,   -- UUID
  type                  TEXT NOT NULL CHECK (type IN ('span','dt','feeder','device_offline')),
  state                 TEXT NOT NULL DEFAULT 'detected'
                          CHECK (state IN ('detected','acknowledged','crew_assigned','resolved','verified','closed')),
  feeder_id             TEXT,
  dt_id                 TEXT,
  upstream_pole_id      TEXT,               -- live side of boundary (NULL for feeder/DT fault)
  downstream_pole_id    TEXT,               -- first dark pole
  fault_lat             DOUBLE PRECISION,   -- midpoint of boundary span
  fault_lon             DOUBLE PRECISION,
  pincode               TEXT,
  affected_pole_ids     TEXT[]  NOT NULL DEFAULT '{}',
  affected_households   INT     NOT NULL DEFAULT 0,
  confidence            DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  confidence_reasons    JSONB   NOT NULL DEFAULT '[]',
  topology_source       TEXT CHECK (topology_source IN ('known','inferred','mixed')),
  boundary_approximate  BOOLEAN NOT NULL DEFAULT false,
  suppressed_by_outage  BOOLEAN NOT NULL DEFAULT false,
  outage_id             TEXT,               -- which scheduled outage if suppressed
  ai_summary            TEXT,               -- LLM-generated or template
  ai_summary_source     TEXT CHECK (ai_summary_source IN ('llm','template')),
  dispatch_note         TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at           TIMESTAMPTZ,
  verified_at           TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_incidents_state   ON incidents(state);
CREATE INDEX IF NOT EXISTS idx_incidents_created ON incidents(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_incidents_feeder  ON incidents(feeder_id);
CREATE INDEX IF NOT EXISTS idx_incidents_dt      ON incidents(dt_id);

-- Audit trail of all state transitions
CREATE TABLE IF NOT EXISTS incident_history (
  id           SERIAL PRIMARY KEY,
  incident_id  TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  from_state   TEXT,
  to_state     TEXT NOT NULL,
  changed_by   TEXT NOT NULL DEFAULT 'system',
  reason       TEXT,
  changed_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_inc_history_incident ON incident_history(incident_id);

-- ----------------------------------------------------------------
-- Scheduled outages (mocked in-process, persisted for query)
-- ----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS scheduled_outages (
  id         TEXT PRIMARY KEY,
  scope      TEXT NOT NULL CHECK (scope IN ('feeder','dt')),
  target_id  TEXT NOT NULL,
  start_time TIMESTAMPTZ NOT NULL,
  end_time   TIMESTAMPTZ NOT NULL,
  reason     TEXT,
  cancelled  BOOLEAN NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS idx_outages_target ON scheduled_outages(target_id, start_time, end_time);

-- ----------------------------------------------------------------
-- Seed marker — prevents double-seeding on restart
-- ----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS seed_meta (
  key    TEXT PRIMARY KEY,
  value  TEXT,
  set_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
