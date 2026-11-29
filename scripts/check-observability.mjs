import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';

const prometheus = 'http://localhost:' + (process.env.PROMETHEUS_PORT || '9090');
const grafana = 'http://localhost:' + (process.env.GRAFANA_PORT || '3001');

async function retry(check) {
  const until = Date.now() + 30000;
  while (Date.now() < until) {
    if (await check().catch(() => false)) return;
    await setTimeout(1000);
  }
  throw new Error('Observability service did not reach readiness.');
}

await retry(async () => {
  const targets = await (await fetch(prometheus + '/api/v1/targets')).json();
  const active = targets.data.activeTargets;
  return ['api','ingestion','worker','simulator'].every(job => active.some(target => target.labels.job === job && target.health === 'up'));
});
const seriesUrl = new URL('/api/v1/series', prometheus);
seriesUrl.searchParams.set('match[]','{__name__=~"factorypulse_.*"}');
const series = await (await fetch(seriesUrl)).json();
const labelNames = ['factoryId','factory_id','userId','user_id','deviceId','device_id'];
assert.ok(series.data.length > 0);
assert.ok(series.data.every(labels => labelNames.every(label => !(label in labels))),
  'FactoryPulse metrics exclude user, factory and device IDs');
const readings = await (await fetch(prometheus + '/api/v1/query?query=factorypulse_mqtt_readings_total')).json();
assert.ok(readings.data.result.some(series => Number(series.value[1]) > 0), 'Ingestion publishes a real reading counter');

const headers = { Authorization: 'Basic ' + Buffer.from('admin:' + (process.env.GRAFANA_ADMIN_PASSWORD || 'factorypulse-grafana-local')).toString('base64') };
await retry(async () => (await fetch(grafana + '/api/health')).ok);
const datasource = await fetch(grafana + '/api/datasources/uid/factorypulse-prometheus/health', {headers});
assert.equal(datasource.status,200);
assert.equal((await datasource.json()).status,'OK');
const dashboard = await fetch(grafana + '/api/dashboards/uid/factorypulse-application',{headers});
assert.equal(dashboard.status,200);
console.log('Prometheus scraped all four processes and Grafana provisioned the dashboard and healthy data source.');
