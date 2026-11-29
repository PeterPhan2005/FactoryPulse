# Architecture

| Process | Responsibility | Durable state |
|---|---|---|
| Init | Checksummed migrations under an advisory lock and transactional demo seed | PostgreSQL schema and seed |
| API | Auth, scoped REST commands, reports, private simulator API and Socket.IO gateway | PostgreSQL rows and outbox |
| Ingestion | MQTT decoding, transaction-level device locks, dedup, telemetry, rule evaluation and live state | PostgreSQL and Timescale hypertable |
| Worker | Offline scan, preventive schedules, scenario lease expiry, outbox, notifications and SMTP | PostgreSQL with occurrence and event uniqueness |
| Simulator | Bounded publishing, sequence and boot generation, synthetic scenarios | Heartbeat and scenario state through the private API |
| Web | React, query cache and charts behind Nginx | Browser holds the current view, session cookies and query cache |

## Telemetry transaction

Mosquitto authenticates the ingestor and simulator separately. The ingestor subscribes at QoS 1 using a stable client ID and a persistent MQTT 3.1.1 session. The simulator publishes at QoS 1 without retaining messages and can publish for all simulated devices. The ACL allows it to write only the telemetry namespace.

Ingestion checks topic and body, payload size, packet schema, sensor range and age. The transaction locks device live state and checks both message identities, inserts readings and advances the live watermark only for a fresh packet with valid boot, sequence and time ordering. Rules evaluate within the same transaction. Offline detection uses the last received live reading and acquires the same device lock. Late packets are available in history and do not advance alerts or reset offline timers.

For QoS 1, MQTT.js sends PUBACK after `handleMessage` completes successfully. Ingestion waits for the PostgreSQL commit. For transitory database failures it closes the connection and withholds ACK. Redelivery relies on the broker's persistent session, bounded queue and persistence behavior. A crash before the broker persists its own state, overflow, or simulator sampling while disconnected can produce gaps. The replay scenario in integration demonstrates behavior under a controlled outage and does not establish lossless delivery.

## Commands and events

Manager commands and technician workflow transitions run in transactions, check role and assignment in the factory scope, and use version or revision checks where required. Creation of a manual incident, work order or simulation requires an idempotency key scoped to the user, factory and operation. A duplicate request with unchanged canonical content replays the original response for 24 hours.

The outbox worker writes notifications and email jobs idempotently, then publishes minimal invalidation hints to Redis. Redis publication may repeat after a crash. The UI rereads PostgreSQL. SMTP delivery can repeat if the provider accepted the message before the worker committed its sent state. SMTP in the default stack is local Mailpit.

## Storage and deployment

TimescaleDB uses one-day telemetry chunks and a default 30-day retention policy. A chunk drops once its full interval qualifies, so the effective window can extend past the configured duration. Dedup metadata is eligible after the configured telemetry retention plus two days, and only after two days since receipt. Boot history, state changes, incidents, work orders and audit entries live independently of readings.

The default stack is loopback-only for the browser and Mailpit. Nginx rejects the private simulator endpoints. The simulator reaches the API over its internal network with a dedicated bearer credential and does not connect to PostgreSQL. The optional observability profile also binds to loopback. The Compose configuration uses local demo credentials. A production configuration requires site-specific TLS, broker credentials and provisioning, external operational review, backup and disaster recovery, and a separate decision about private network access.
