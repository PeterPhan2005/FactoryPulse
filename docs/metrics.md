# Metrics

## Operational reports

Reports use a UTC half-open range capped at 30 days. Availability clips each device to its commissioning and archive times. Durations are summed across devices before ratios are calculated.

| Metric | Formula |
|---|---|
| Running | Online and running |
| Stopped | Online and stopped |
| Maintenance | Online and in maintenance |
| Offline | Connectivity state offline, regardless of the last reported operation |
| Unknown | Unknown connectivity or online with unknown operation |
| Observed running availability | `100 × running / (running + stopped + maintenance + offline)` |
| Data coverage | `100 × (monitored − unknown) / monitored` |
| Downtime | Stopped + maintenance + offline |
| Mean time to resolve critical auto incidents | Mean hours between opening and resolution for auto incidents with a critical alert, with both times inside the window |
| Observed running hours per critical incident | Total running hours divided by distinct auto incidents with a critical alert opened inside the window |

A zero denominator yields null. Coverage below 80% is marked in the UI. An offline interval starts at the server's detection time. Reliability figures use simulated incidents and server-observed device states as proxies. Maintenance counts use the corresponding order event's date. Current overdue count uses the reporting time. The by-state cohort uses orders created in the window.

## Prometheus

HTTP duration is measured on a monotonic clock. Ingestion duration extends through commit. Telemetry lag is the server receipt minus observation time in seconds, with a zero floor for allowed future skew. HTTP and ingestion duration buckets are 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2 and 5 seconds. Ingestion outcomes are accepted, late, duplicate, rejected and database error. The simulator tracks broker acknowledgements, failed and skipped publications, and duplicate attempts.

Metrics labels include templated routes, HTTP methods and status classes, bounded reason names, alert kind and severity. Device, user and factory IDs appear only in data systems and relevant structured logs. Prometheus scrapes every 10 seconds. Grafana provisions its data source and operational charts. Per-device counts in FactoryPulse are read from the database.
