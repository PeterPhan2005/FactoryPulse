CREATE TYPE scenario_state AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'CANCELLED', 'FAILED');
CREATE TYPE scenario_type AS ENUM ('NORMAL', 'OVERHEAT', 'VIBRATION_SPIKE', 'POWER_SPIKE', 'STOPPED', 'OFFLINE', 'DUPLICATE', 'OUT_OF_ORDER');
CREATE TYPE email_status AS ENUM ('PENDING', 'SENT', 'FAILED');

CREATE TABLE simulator_instances (
    instance_id uuid PRIMARY KEY,
    last_heartbeat_at timestamptz NOT NULL,
    broker_connected boolean NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE simulator_scenarios (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL,
    device_id uuid NOT NULL,
    type scenario_type NOT NULL,
    state scenario_state NOT NULL DEFAULT 'QUEUED',
    duration_sec integer NOT NULL CHECK (duration_sec BETWEEN 10 AND 300),
    params_json jsonb NOT NULL DEFAULT '{}',
    requested_by uuid NOT NULL REFERENCES users(id),
    requested_at timestamptz NOT NULL DEFAULT now(),
    starts_at timestamptz,
    ends_at timestamptz,
    stopped_at timestamptz,
    claimed_by_instance_id uuid REFERENCES simulator_instances(instance_id),
    lease_until timestamptz,
    failure_reason text,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (factory_id, device_id, id),
    FOREIGN KEY (factory_id, device_id) REFERENCES devices(factory_id, id)
);
CREATE UNIQUE INDEX simulator_scenarios_active ON simulator_scenarios(device_id) WHERE state IN ('QUEUED', 'RUNNING');
CREATE INDEX simulator_scenarios_device ON simulator_scenarios(factory_id, device_id, requested_at DESC);
CREATE INDEX simulator_scenarios_requester ON simulator_scenarios(requested_by);
CREATE INDEX simulator_scenarios_owner ON simulator_scenarios(claimed_by_instance_id);

CREATE TABLE simulator_runtime (
    device_id uuid PRIMARY KEY,
    factory_id uuid NOT NULL,
    boot_id uuid NOT NULL,
    last_seq bigint NOT NULL CHECK (last_seq >= 0),
    last_heartbeat_at timestamptz NOT NULL,
    active_scenario_id uuid,
    operating_state operating_state NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, device_id),
    FOREIGN KEY (factory_id, device_id) REFERENCES devices(factory_id, id),
    FOREIGN KEY (factory_id, device_id, active_scenario_id) REFERENCES simulator_scenarios(factory_id, device_id, id)
);

CREATE TABLE outbox_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL REFERENCES factories(id),
    type text NOT NULL,
    schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version > 0),
    aggregate_id uuid NOT NULL,
    actor_user_id uuid REFERENCES users(id),
    payload_json jsonb NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    published_at timestamptz,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id)
);
CREATE INDEX outbox_events_pending ON outbox_events(next_attempt_at, id) WHERE published_at IS NULL;
CREATE INDEX outbox_events_actor ON outbox_events(actor_user_id);

CREATE TABLE processed_events (
    consumer text NOT NULL,
    event_id uuid NOT NULL REFERENCES outbox_events(id),
    processed_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (consumer, event_id)
);
CREATE INDEX processed_events_event ON processed_events(event_id);

CREATE TABLE notifications (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL,
    recipient_user_id uuid NOT NULL,
    event_id uuid NOT NULL,
    kind text NOT NULL,
    title text NOT NULL,
    body text NOT NULL,
    entity_type text NOT NULL,
    entity_id uuid NOT NULL,
    read_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (recipient_user_id, event_id, kind),
    FOREIGN KEY (factory_id, recipient_user_id) REFERENCES factory_memberships(factory_id, user_id),
    FOREIGN KEY (factory_id, event_id) REFERENCES outbox_events(factory_id, id)
);
CREATE INDEX notifications_inbox ON notifications(factory_id, recipient_user_id, read_at, created_at DESC);
CREATE INDEX notifications_event ON notifications(factory_id, event_id);

CREATE TABLE notification_preferences (
    factory_id uuid NOT NULL,
    user_id uuid NOT NULL,
    email_enabled boolean NOT NULL DEFAULT false,
    critical_alerts boolean NOT NULL DEFAULT true,
    assignment boolean NOT NULL DEFAULT true,
    incident_updates boolean NOT NULL DEFAULT true,
    maintenance_due boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (factory_id, user_id),
    FOREIGN KEY (factory_id, user_id) REFERENCES factory_memberships(factory_id, user_id)
);

CREATE TABLE email_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL,
    event_id uuid NOT NULL,
    recipient_email text NOT NULL,
    template text NOT NULL,
    payload_json jsonb NOT NULL,
    status email_status NOT NULL DEFAULT 'PENDING',
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    lease_until timestamptz,
    sent_at timestamptz,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (event_id, recipient_email, template),
    FOREIGN KEY (factory_id, event_id) REFERENCES outbox_events(factory_id, id)
);
CREATE INDEX email_jobs_pending ON email_jobs(next_attempt_at, id) WHERE status = 'PENDING';
CREATE INDEX email_jobs_event ON email_jobs(factory_id, event_id);

CREATE TABLE audit_logs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid REFERENCES factories(id),
    actor_user_id uuid REFERENCES users(id),
    action text NOT NULL,
    entity_type text NOT NULL,
    entity_id uuid NOT NULL,
    summary text NOT NULL,
    changes_json jsonb NOT NULL DEFAULT '{}',
    request_id text,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id)
);
CREATE INDEX audit_logs_timeline ON audit_logs(factory_id, occurred_at DESC, id);
CREATE INDEX audit_logs_actor ON audit_logs(actor_user_id);

CREATE TABLE idempotency_keys (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL REFERENCES factories(id),
    actor_user_id uuid NOT NULL REFERENCES users(id),
    operation text NOT NULL,
    key text NOT NULL CHECK (length(key) BETWEEN 16 AND 128),
    request_hash text NOT NULL,
    response_json jsonb,
    status_code integer,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (factory_id, actor_user_id, operation, key)
);
CREATE INDEX idempotency_keys_expiry ON idempotency_keys(expires_at);
CREATE INDEX idempotency_keys_actor ON idempotency_keys(actor_user_id);
