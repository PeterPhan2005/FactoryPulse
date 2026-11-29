CREATE TYPE telemetry_quality AS ENUM ('GOOD', 'LATE');
CREATE TYPE message_disposition AS ENUM ('LIVE', 'LATE');
CREATE TYPE state_kind AS ENUM ('CONNECTIVITY', 'OPERATING');

CREATE TABLE device_boots (
    factory_id uuid NOT NULL,
    device_id uuid NOT NULL,
    boot_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (factory_id, device_id, boot_id),
    FOREIGN KEY (factory_id, device_id) REFERENCES devices(factory_id, id)
);

CREATE TABLE telemetry_messages (
    message_id uuid PRIMARY KEY,
    factory_id uuid NOT NULL,
    device_id uuid NOT NULL,
    boot_id uuid NOT NULL,
    seq bigint NOT NULL CHECK (seq BETWEEN 0 AND 9007199254740991),
    observed_at timestamptz NOT NULL,
    received_at timestamptz NOT NULL,
    payload_hash text NOT NULL,
    disposition message_disposition NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (device_id, boot_id, seq),
    FOREIGN KEY (factory_id, device_id) REFERENCES devices(factory_id, id)
);
CREATE INDEX telemetry_messages_received ON telemetry_messages(received_at);
CREATE INDEX telemetry_messages_device ON telemetry_messages(factory_id, device_id);

CREATE TABLE telemetry_readings (
    observed_at timestamptz NOT NULL,
    factory_id uuid NOT NULL,
    device_id uuid NOT NULL,
    sensor_id uuid NOT NULL,
    message_id uuid NOT NULL,
    received_at timestamptz NOT NULL,
    value finite_float NOT NULL,
    quality telemetry_quality NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (observed_at, message_id, sensor_id),
    FOREIGN KEY (factory_id, device_id, sensor_id) REFERENCES sensors(factory_id, device_id, id)
);
SELECT create_hypertable('telemetry_readings', by_range('observed_at', INTERVAL '1 day'));
CREATE INDEX telemetry_readings_device_metric ON telemetry_readings(device_id, sensor_id, observed_at DESC);
CREATE INDEX telemetry_readings_factory_time ON telemetry_readings(factory_id, observed_at DESC);
CREATE INDEX telemetry_readings_sensor_fk ON telemetry_readings(factory_id, device_id, sensor_id);
SELECT add_retention_policy('telemetry_readings', INTERVAL '30 days');

CREATE TABLE device_state_history (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL,
    device_id uuid NOT NULL,
    state_kind state_kind NOT NULL,
    from_state text,
    to_state text NOT NULL,
    effective_at timestamptz NOT NULL,
    cause text NOT NULL,
    event_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (device_id, state_kind, event_id),
    FOREIGN KEY (factory_id, device_id) REFERENCES devices(factory_id, id),
    CHECK (CASE state_kind
        WHEN 'CONNECTIVITY' THEN to_state IN ('UNKNOWN', 'ONLINE', 'OFFLINE')
            AND (from_state IS NULL OR from_state IN ('UNKNOWN', 'ONLINE', 'OFFLINE'))
        WHEN 'OPERATING' THEN to_state IN ('UNKNOWN', 'RUNNING', 'STOPPED', 'MAINTENANCE')
            AND (from_state IS NULL OR from_state IN ('UNKNOWN', 'RUNNING', 'STOPPED', 'MAINTENANCE'))
    END)
);
CREATE INDEX device_state_history_timeline ON device_state_history(factory_id, device_id, state_kind, effective_at DESC, id);
