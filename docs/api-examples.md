# API examples

The local API is at `http://localhost:8080/api/v1`. Use the generated [Swagger UI](http://localhost:8080/api/docs) or [OpenAPI JSON](http://localhost:8080/api/docs-json). A static copy is available in [openapi.json](openapi.json). Responses contain a `data` field. Lists include `meta` with page, page size, total and total pages.

## Session and scoped records

```sh
base=http://localhost:8080/api/v1
cookies=$(mktemp)
csrf=$(curl -fsS -c "$cookies" "$base/auth/csrf" | jq -r .data.csrfToken)
curl -fsS -b "$cookies" -c "$cookies" \
  -H 'Content-Type: application/json' -H 'Origin: http://localhost:8080' \
  -H "X-CSRF-Token: $csrf" \
  --data '{"email":"manager@factorypulse.demo","password":"FactoryPulseDemo!2026"}' \
  "$base/auth/login"
factory=$(curl -fsS -b "$cookies" "$base/factories" | jq -r '.data[0].id')
curl -fsS -b "$cookies" "$base/factories/$factory/dashboard/overview"
curl -fsS -b "$cookies" "$base/factories/$factory/devices?page=1&pageSize=12"
rm -f "$cookies"
```

For later mutations, send the current `fp_csrf` cookie value in `X-CSRF-Token` and the same `Origin`. Include a unique 16–128 character `Idempotency-Key` for creating manual incidents, work orders and scenarios. Use the record's version or revision for commands which require it. Unauthorized nested IDs return 404.

## MQTT sample

The ingestor expects QoS 1, a topic of `factorypulse/v1/devices/{deviceKey}/telemetry`, a non-retained UTF-8 JSON payload up to 8 KiB and registered enabled metrics. The sample structure below uses a fixed historical timestamp for illustration. A running simulator supplies fresh timestamps and unique IDs.

```json
{
  "schemaVersion": 1,
  "messageId": "6b7ea631-1c8c-449e-a69b-9e80e48c5d13",
  "deviceKey": "north-l1-m01",
  "bootId": "937b5451-07dc-4a73-9118-cb00b07432df",
  "seq": 124,
  "observedAt": "2026-11-29T12:00:04.000Z",
  "operatingState": "RUNNING",
  "metrics": {"temperature_c": 65.2, "vibration_mm_s": 1.8, "power_kw": 4.1, "rpm": 1450}
}
```
