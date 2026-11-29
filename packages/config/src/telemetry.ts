import { integer } from './runtime.js';

export function retentionDays() {
  return integer('TELEMETRY_RETENTION_DAYS', 30, 1, 30);
}
