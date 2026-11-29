CREATE EXTENSION IF NOT EXISTS timescaledb;

CREATE TYPE factory_role AS ENUM ('MANAGER', 'OPERATOR', 'TECHNICIAN', 'VIEWER');
CREATE TYPE connectivity AS ENUM ('UNKNOWN', 'ONLINE', 'OFFLINE');
CREATE TYPE operating_state AS ENUM ('UNKNOWN', 'RUNNING', 'STOPPED', 'MAINTENANCE');
CREATE TYPE equipment_type AS ENUM ('MOTOR', 'PUMP', 'COMPRESSOR', 'CONVEYOR', 'CNC', 'FAN', 'OTHER');

CREATE TABLE users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text NOT NULL UNIQUE CHECK (email = lower(trim(email))),
    password_hash text NOT NULL,
    display_name text NOT NULL CHECK (length(display_name) BETWEEN 2 AND 100),
    is_admin boolean NOT NULL DEFAULT false,
    disabled_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id),
    family_id uuid NOT NULL,
    refresh_hash text NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    replaced_by_id uuid REFERENCES auth_sessions(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_sessions_user ON auth_sessions(user_id);
CREATE INDEX auth_sessions_family ON auth_sessions(family_id);
CREATE INDEX auth_sessions_replacement ON auth_sessions(replaced_by_id);

CREATE TABLE factories (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    code text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9-]{2,12}$'),
    name text NOT NULL CHECK (length(name) BETWEEN 2 AND 100),
    description text NOT NULL DEFAULT '',
    timezone text NOT NULL DEFAULT 'UTC',
    archived_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE factory_memberships (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL REFERENCES factories(id),
    user_id uuid NOT NULL REFERENCES users(id),
    role factory_role NOT NULL,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (factory_id, user_id)
);
CREATE INDEX factory_memberships_user ON factory_memberships(user_id);
CREATE INDEX factory_memberships_active_role ON factory_memberships(factory_id, role) WHERE revoked_at IS NULL;

CREATE TABLE areas (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL REFERENCES factories(id),
    name text NOT NULL CHECK (length(name) BETWEEN 2 AND 100),
    code text NOT NULL CHECK (length(code) BETWEEN 2 AND 20),
    archived_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (factory_id, code)
);

CREATE TABLE production_lines (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL REFERENCES factories(id),
    area_id uuid NOT NULL,
    name text NOT NULL CHECK (length(name) BETWEEN 2 AND 100),
    code text NOT NULL CHECK (length(code) BETWEEN 2 AND 20),
    archived_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (factory_id, code),
    FOREIGN KEY (factory_id, area_id) REFERENCES areas(factory_id, id)
);
CREATE INDEX production_lines_area ON production_lines(factory_id, area_id);

CREATE TABLE devices (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL REFERENCES factories(id),
    line_id uuid NOT NULL,
    device_key text NOT NULL UNIQUE CHECK (device_key ~ '^[a-z0-9][a-z0-9-]{2,47}$'),
    name text NOT NULL CHECK (length(name) BETWEEN 2 AND 100),
    equipment_type equipment_type NOT NULL,
    manufacturer text,
    model text,
    serial_number text,
    expected_interval_sec integer NOT NULL CHECK (expected_interval_sec BETWEEN 1 AND 300),
    offline_timeout_sec integer NOT NULL CHECK (offline_timeout_sec BETWEEN 5 AND 3600),
    simulation_enabled boolean NOT NULL DEFAULT false,
    commissioned_at timestamptz NOT NULL DEFAULT now(),
    archived_at timestamptz,
    config_revision integer NOT NULL DEFAULT 1 CHECK (config_revision > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (factory_id, serial_number),
    FOREIGN KEY (factory_id, line_id) REFERENCES production_lines(factory_id, id),
    CHECK (offline_timeout_sec >= 2 * expected_interval_sec)
);
CREATE INDEX devices_line ON devices(factory_id, line_id);

CREATE DOMAIN finite_float AS double precision
    CHECK (VALUE > '-Infinity'::double precision AND VALUE < 'Infinity'::double precision);

CREATE TABLE sensors (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL,
    device_id uuid NOT NULL,
    metric_key text NOT NULL CHECK (metric_key ~ '^[a-z][a-z0-9_]{1,31}$'),
    display_name text NOT NULL CHECK (length(display_name) BETWEEN 2 AND 100),
    unit text NOT NULL CHECK (unit IN ('°C', 'mm/s', 'kW', 'rpm', '%', 'bar', 'A', 'V')),
    min_valid finite_float NOT NULL,
    max_valid finite_float NOT NULL,
    precision integer NOT NULL CHECK (precision BETWEEN 0 AND 4),
    enabled boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (factory_id, device_id, id),
    UNIQUE (device_id, metric_key),
    FOREIGN KEY (factory_id, device_id) REFERENCES devices(factory_id, id),
    CHECK (min_valid < max_valid)
);

CREATE TABLE device_live_state (
    device_id uuid PRIMARY KEY,
    factory_id uuid NOT NULL,
    connectivity connectivity NOT NULL DEFAULT 'UNKNOWN',
    operating_state operating_state NOT NULL DEFAULT 'UNKNOWN',
    last_received_at timestamptz,
    last_event_at timestamptz,
    last_seq bigint CHECK (last_seq >= 0),
    boot_id uuid,
    latest_values_json jsonb NOT NULL DEFAULT '{}',
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    changed_at timestamptz NOT NULL DEFAULT now(),
    first_seen_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, device_id),
    FOREIGN KEY (factory_id, device_id) REFERENCES devices(factory_id, id)
);
