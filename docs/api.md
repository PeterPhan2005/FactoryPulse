# Implemented REST API v0.1

Base `/api/v1`. Success `{data: ...}`; errors `{error:{code,message}}`. Lists return `{data:{items,total,page,pageSize}}` unless stated. Defaults page 1 size 50, max 100. `F=/factories/{factoryId}`, `D=F/devices/{deviceId}`. Auth: HttpOnly `fp_session` cookie; all authenticated mutations require `X-CSRF-Token` returned by login or auth/me. `M` manager/global admin, `O` manager/operator, `T` assigned technician, `R` factory member. Cross-scope IDs return 404. All endpoints not listed here are not promised to be implemented.

| Verb | Path | Access | Request / response |
|---|---|---|---|
| GET | /health/live, /health/ready | Public | status and storage |
| POST | /auth/login | Public | email,password → user,csrfToken,factories |
| GET | /auth/me | Signed in | user,csrfToken,factories |
| POST | /auth/logout | Signed in | {} → loggedOut |
| GET | /factories | Signed in | accessible factories array |
| GET | F | R | factory + role |
| GET | F/members | R | array, email manager only |
| GET | F/overview | R | counts, line health, active alerts |
| GET | F/events | R | SSE update hints (refetch DB) |
| GET | F/areas, F/lines | R | lists |
| POST | F/areas | M | code,name |
| POST | F/lines | M | code,name,areaId |
| GET | F/devices | R | list, q,lineId,connectivity,operatingState,page |
| POST | F/devices | M | deviceKey,name,lineId,equipmentType?,simulationEnabled?,expectedIntervalSec?,offlineTimeoutSec? |
| GET | D, D/live | R | device, current metrics, state |
| GET | F/devices/live-batch | R | ids comma-separated max 12 |
| PATCH | D | M | expectedRevision (version),name?,lineId?,simulationEnabled? |
| GET | D/state-history | R | latest 200 state rows paginated |
| GET | D/telemetry | R | metrics comma list ≤4, from,to UTC, bucket raw/10s/1m/5m/15m/1h/1d; default 15m/10s; raw ≤1h, 5000 total; aggregate ≤2000 per series |
| GET | F/rules, D/rules | R | list |
| GET | D/rules/{id} | R | rule |
| PATCH | D/rules/{id} | M | expectedRevision,name?,severity?,enabled?,comparator?,threshold?,clearThreshold?,triggerCount?,clearCount? |
| GET | F/alerts, F/alerts/{id} | R | list/detail; default active; state=ALL history |
| POST | F/alerts/{id}/acknowledge | O | expectedRevision? |
| GET | F/incidents, F/incidents/{id} | R | list/detail; default active; state=ALL history |
| POST | F/incidents | M | deviceId,title,description?,severity |
| POST | F/incidents/{id}/acknowledge | O | expectedVersion |
| POST | F/incidents/{id}/resolve | M | expectedVersion,resolutionNote ≥10 chars |
| GET | F/incidents/{id}/alerts, /work-orders | R | linked lists |
| GET | F/incidents/{id}/notes | R | notes array |
| POST | F/incidents/{id}/notes | M/O/technician | body |
| GET | F/work-orders, F/work-orders/{id} | R | list/detail with allowedActions on detail |
| POST | F/work-orders | M | deviceId,incidentId?,title,description?,priority?,assigneeUserId?,dueAt? |
| POST | F/work-orders/{id}/assign | M | expectedVersion,assigneeUserId,note? |
| POST | F/work-orders/{id}/start, /resume | T | expectedVersion |
| POST | F/work-orders/{id}/pause | M/T | expectedVersion,note |
| POST | F/work-orders/{id}/complete | T | expectedVersion,completionNote |
| POST | F/work-orders/{id}/cancel | M | expectedVersion,reason |
| POST | F/work-orders/{id}/notes | M/T | note |
| GET | F/work-orders/{id}/history | R | history array |
| GET | F/maintenance-plans, F/maintenance-plans/{id} | R | list/detail |
| POST | F/maintenance-plans | M | deviceId,name,instructions,intervalDays,leadDays,nextDueDate,defaultAssigneeUserId?,enabled? |
| PATCH | F/maintenance-plans/{id} | M | expectedVersion,enabled |
| GET | F/maintenance-plans/{id}/occurrences | R | array |
| GET | F/simulator/status, F/simulator/scenarios | M | runtime status, counters/list |
| POST | D/simulator/scenarios | M | type,durationSec 10–300,params.target? |
| POST | D/simulator/{scenarioId}/stop | M | expectedVersion (v0.1 path differs from blueprint) |
| GET | F/reports/availability | R | from,to UTC, max 30d, actual duration metrics |
| GET | F/notifications | R | own list, unreadOnly? |
| PATCH | F/notifications/{id} | recipient | read:boolean |
| POST | F/notifications/read-all | R | {} |
| GET | F/audit | M | newest-first list |

Optional `Idempotency-Key` on manual incident/work-order/scenario creation; reuse exact JSON request body and key to replay, conflict on changed body. No expiry in prototype. Version conflicts return 409. This list documents the implemented subset; not full OpenAPI or original blueprint parity. Internal telemetry ingestion is a domain method (not exposed via HTTP). Simulator modes NORMAL, OVERHEAT, VIBRATION_SPIKE, POWER_SPIKE, STOPPED, OFFLINE, DUPLICATE, OUT_OF_ORDER.
