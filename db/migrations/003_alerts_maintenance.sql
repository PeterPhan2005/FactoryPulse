CREATE TYPE severity AS ENUM ('INFO', 'WARNING', 'CRITICAL');
CREATE TYPE rule_kind AS ENUM ('THRESHOLD', 'OFFLINE');
CREATE TYPE rule_comparator AS ENUM ('GT', 'LT');
CREATE TYPE alert_state AS ENUM ('OPEN', 'ACKNOWLEDGED', 'CLEARED');
CREATE TYPE incident_state AS ENUM ('OPEN', 'ACKNOWLEDGED', 'RESOLVED');
CREATE TYPE incident_source AS ENUM ('AUTO', 'MANUAL');
CREATE TYPE work_priority AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'URGENT');
CREATE TYPE work_order_state AS ENUM ('OPEN', 'ASSIGNED', 'IN_PROGRESS', 'PAUSED', 'COMPLETED', 'CANCELLED');
CREATE TYPE occurrence_outcome AS ENUM ('GENERATED', 'SKIPPED');

CREATE TABLE factory_counters (
    factory_id uuid PRIMARY KEY REFERENCES factories(id),
    next_incident_number bigint NOT NULL DEFAULT 1 CHECK (next_incident_number > 0),
    next_work_order_number bigint NOT NULL DEFAULT 1 CHECK (next_work_order_number > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE alert_rules (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL,
    device_id uuid NOT NULL,
    sensor_id uuid,
    kind rule_kind NOT NULL,
    name text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
    comparator rule_comparator,
    threshold finite_float,
    clear_threshold finite_float,
    trigger_count integer NOT NULL DEFAULT 1 CHECK (trigger_count BETWEEN 1 AND 20),
    clear_count integer NOT NULL DEFAULT 1 CHECK (clear_count BETWEEN 1 AND 20),
    severity severity NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    archived_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (factory_id, device_id, id),
    FOREIGN KEY (factory_id, device_id) REFERENCES devices(factory_id, id),
    FOREIGN KEY (factory_id, device_id, sensor_id) REFERENCES sensors(factory_id, device_id, id),
    CHECK (
        (kind = 'THRESHOLD' AND sensor_id IS NOT NULL AND comparator IS NOT NULL
            AND threshold IS NOT NULL AND clear_threshold IS NOT NULL
            AND (CASE comparator WHEN 'GT' THEN clear_threshold < threshold ELSE clear_threshold > threshold END))
        OR
        (kind = 'OFFLINE' AND sensor_id IS NULL AND comparator IS NULL AND threshold IS NULL
            AND clear_threshold IS NULL AND trigger_count = 1 AND clear_count = 1)
    )
);
CREATE UNIQUE INDEX alert_rules_offline ON alert_rules(device_id) WHERE kind = 'OFFLINE' AND archived_at IS NULL;
CREATE INDEX alert_rules_sensor ON alert_rules(factory_id, device_id, sensor_id);

CREATE TABLE incidents (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL,
    device_id uuid NOT NULL,
    number text NOT NULL,
    title text NOT NULL,
    description text NOT NULL,
    severity severity NOT NULL,
    source incident_source NOT NULL,
    state incident_state NOT NULL DEFAULT 'OPEN',
    opened_at timestamptz NOT NULL DEFAULT now(),
    acknowledged_at timestamptz,
    acknowledged_by uuid REFERENCES users(id),
    resolved_at timestamptz,
    resolved_by uuid REFERENCES users(id),
    resolution_note text,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (factory_id, device_id, id),
    UNIQUE (factory_id, number),
    FOREIGN KEY (factory_id, device_id) REFERENCES devices(factory_id, id)
);
CREATE UNIQUE INDEX incidents_active_auto ON incidents(device_id) WHERE source = 'AUTO' AND state IN ('OPEN', 'ACKNOWLEDGED');
CREATE INDEX incidents_factory_state ON incidents(factory_id, state, opened_at DESC);
CREATE INDEX incidents_device_time ON incidents(device_id, opened_at DESC);
CREATE INDEX incidents_acknowledged_by ON incidents(acknowledged_by);
CREATE INDEX incidents_resolved_by ON incidents(resolved_by);

CREATE TABLE alerts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL,
    device_id uuid NOT NULL,
    rule_id uuid NOT NULL,
    incident_id uuid NOT NULL,
    severity severity NOT NULL,
    state alert_state NOT NULL DEFAULT 'OPEN',
    first_breach_at timestamptz NOT NULL,
    triggered_at timestamptz NOT NULL,
    last_breach_at timestamptz NOT NULL,
    acknowledged_at timestamptz,
    acknowledged_by uuid REFERENCES users(id),
    cleared_at timestamptz,
    clear_reason text,
    trigger_value finite_float,
    rule_snapshot_json jsonb NOT NULL,
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (factory_id, device_id, rule_id, id),
    FOREIGN KEY (factory_id, device_id, rule_id) REFERENCES alert_rules(factory_id, device_id, id),
    FOREIGN KEY (factory_id, device_id, incident_id) REFERENCES incidents(factory_id, device_id, id)
);
CREATE UNIQUE INDEX alerts_active_rule ON alerts(rule_id) WHERE state IN ('OPEN', 'ACKNOWLEDGED');
CREATE INDEX alerts_factory_state ON alerts(factory_id, state, severity, triggered_at DESC);
CREATE INDEX alerts_incident ON alerts(factory_id, device_id, incident_id);
CREATE INDEX alerts_acknowledged_by ON alerts(acknowledged_by);

CREATE TABLE rule_states (
    rule_id uuid PRIMARY KEY,
    factory_id uuid NOT NULL,
    device_id uuid NOT NULL,
    breach_streak integer NOT NULL DEFAULT 0 CHECK (breach_streak >= 0),
    clear_streak integer NOT NULL DEFAULT 0 CHECK (clear_streak >= 0),
    first_breach_at timestamptz,
    active_alert_id uuid,
    last_evaluated_at timestamptz,
    last_message_id uuid,
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, device_id, rule_id),
    FOREIGN KEY (factory_id, device_id, rule_id) REFERENCES alert_rules(factory_id, device_id, id),
    FOREIGN KEY (factory_id, device_id, rule_id, active_alert_id) REFERENCES alerts(factory_id, device_id, rule_id, id)
);

CREATE TABLE incident_notes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL,
    incident_id uuid NOT NULL,
    author_user_id uuid NOT NULL REFERENCES users(id),
    body text NOT NULL CHECK (length(body) BETWEEN 1 AND 3000),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    FOREIGN KEY (factory_id, incident_id) REFERENCES incidents(factory_id, id)
);
CREATE INDEX incident_notes_incident ON incident_notes(factory_id, incident_id, created_at, id);
CREATE INDEX incident_notes_author ON incident_notes(author_user_id);

CREATE TABLE maintenance_plans (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL,
    device_id uuid NOT NULL,
    name text NOT NULL CHECK (length(name) BETWEEN 2 AND 100),
    instructions text NOT NULL CHECK (length(instructions) BETWEEN 3 AND 5000),
    interval_days integer NOT NULL CHECK (interval_days BETWEEN 1 AND 365),
    next_due_date date NOT NULL,
    lead_days integer NOT NULL DEFAULT 0 CHECK (lead_days BETWEEN 0 AND 30 AND lead_days < interval_days),
    default_assignee_user_id uuid,
    enabled boolean NOT NULL DEFAULT true,
    archived_at timestamptz,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (factory_id, device_id, id),
    FOREIGN KEY (factory_id, device_id) REFERENCES devices(factory_id, id),
    FOREIGN KEY (factory_id, default_assignee_user_id) REFERENCES factory_memberships(factory_id, user_id)
);
CREATE INDEX maintenance_plans_assignee ON maintenance_plans(factory_id, default_assignee_user_id);
CREATE INDEX maintenance_plans_due ON maintenance_plans(next_due_date) WHERE enabled AND archived_at IS NULL;

CREATE TABLE work_orders (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL,
    device_id uuid NOT NULL,
    incident_id uuid,
    maintenance_plan_id uuid,
    scheduled_occurrence_date date,
    number text NOT NULL,
    title text NOT NULL CHECK (length(title) BETWEEN 3 AND 160),
    description text NOT NULL CHECK (length(description) <= 10000),
    priority work_priority NOT NULL DEFAULT 'MEDIUM',
    state work_order_state NOT NULL DEFAULT 'OPEN',
    assignee_user_id uuid,
    due_at timestamptz,
    assigned_at timestamptz,
    started_at timestamptz,
    completed_at timestamptz,
    cancelled_at timestamptz,
    cancellation_reason text,
    completion_note text,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (factory_id, maintenance_plan_id, scheduled_occurrence_date, id),
    UNIQUE (factory_id, number),
    UNIQUE (maintenance_plan_id, scheduled_occurrence_date),
    FOREIGN KEY (factory_id, device_id) REFERENCES devices(factory_id, id),
    FOREIGN KEY (factory_id, device_id, incident_id) REFERENCES incidents(factory_id, device_id, id),
    FOREIGN KEY (factory_id, device_id, maintenance_plan_id) REFERENCES maintenance_plans(factory_id, device_id, id),
    FOREIGN KEY (factory_id, assignee_user_id) REFERENCES factory_memberships(factory_id, user_id),
    CHECK ((maintenance_plan_id IS NULL) = (scheduled_occurrence_date IS NULL)),
    CHECK (incident_id IS NULL OR maintenance_plan_id IS NULL)
);
CREATE UNIQUE INDEX work_orders_active_corrective ON work_orders(incident_id)
    WHERE incident_id IS NOT NULL AND state NOT IN ('COMPLETED', 'CANCELLED');
CREATE INDEX work_orders_assignee ON work_orders(factory_id, assignee_user_id);
CREATE INDEX work_orders_incident ON work_orders(factory_id, device_id, incident_id);
CREATE INDEX work_orders_plan ON work_orders(factory_id, device_id, maintenance_plan_id);

CREATE TABLE work_order_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL,
    work_order_id uuid NOT NULL,
    actor_user_id uuid REFERENCES users(id),
    from_state work_order_state,
    to_state work_order_state NOT NULL,
    action text NOT NULL,
    note text,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    FOREIGN KEY (factory_id, work_order_id) REFERENCES work_orders(factory_id, id)
);
CREATE INDEX work_order_events_order ON work_order_events(factory_id, work_order_id, occurred_at, id);
CREATE INDEX work_order_events_actor ON work_order_events(actor_user_id);

CREATE TABLE maintenance_occurrences (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    factory_id uuid NOT NULL,
    plan_id uuid NOT NULL,
    due_date date NOT NULL,
    work_order_id uuid,
    generated_at timestamptz NOT NULL DEFAULT now(),
    outcome occurrence_outcome NOT NULL,
    reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (factory_id, id),
    UNIQUE (plan_id, due_date),
    FOREIGN KEY (factory_id, plan_id) REFERENCES maintenance_plans(factory_id, id),
    FOREIGN KEY (factory_id, plan_id, due_date, work_order_id)
        REFERENCES work_orders(factory_id, maintenance_plan_id, scheduled_occurrence_date, id),
    CHECK ((outcome = 'GENERATED' AND work_order_id IS NOT NULL AND reason IS NULL)
        OR (outcome = 'SKIPPED' AND work_order_id IS NULL AND reason IS NOT NULL))
);
