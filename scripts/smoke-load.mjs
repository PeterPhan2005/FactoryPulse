import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';

function sampleSize(name, fallback, min, max) {
  const number = Number(process.env[name] ?? fallback);
  assert.ok(Number.isInteger(number) && number >= min && number <= max, `Invalid ${name}`);
  return number;
}

function query(statement) {
  const child = spawn('docker', [
    'compose', 'exec', '-T', 'timescale', 'sh', '-ec',
    'psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
  ], { stdio: ['pipe', 'pipe', 'inherit'] });

  return new Promise((resolve, reject) => {
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', status => {
      if (status !== 0) return reject(new Error(`Timescale query exited with status ${status}`));
      try { resolve(JSON.parse(output)); }
      catch (failure) { reject(failure); }
    });
    child.stdin.end(statement);
  });
}

const sampleSec = sampleSize('SMOKE_SECONDS', 15, 5, 120);
const expectedDevices = sampleSize('SMOKE_DEVICES', 12, 1, 500);
const window = await query("SELECT to_json(clock_timestamp());");

await setTimeout(sampleSec * 1000);
const sample = await query(`
  WITH active AS (
    SELECT m.message_id,m.device_id,m.observed_at,m.received_at FROM telemetry_messages m JOIN devices d ON d.id=m.device_id
    WHERE d.simulation_enabled AND m.disposition='LIVE'
      AND m.received_at>='${new Date(window).toISOString()}'::timestamptz
      AND m.received_at<'${new Date(Date.parse(window) + sampleSec * 1000).toISOString()}'::timestamptz
  ), readings AS (
    SELECT count(*) n FROM telemetry_readings r JOIN active m ON m.message_id=r.message_id AND m.observed_at=r.observed_at
    WHERE r.observed_at>='${new Date(Date.parse(window) - 600000).toISOString()}'::timestamptz
  )
  SELECT json_build_object('sampleStart', '${new Date(window).toISOString()}', 'seconds', ${sampleSec},
    'devices', count(DISTINCT device_id), 'messages', count(*), 'readings', (SELECT n FROM readings),
    'messagesPerSecond', round(count(*)::numeric / ${sampleSec},2),
    'receptionLagP95Ms', round((percentile_cont(0.95) WITHIN GROUP (
      ORDER BY greatest(0,extract(epoch FROM received_at-observed_at)*1000)
    ))::numeric,2))
  FROM active;
`);
assert.equal(sample.devices, expectedDevices, 'The configured fleet did not all submit live telemetry during the window');
assert.ok(sample.messages >= expectedDevices && sample.readings >= sample.messages, 'Committed messages should have persisted readings');
console.log(JSON.stringify(sample, null, 2));
