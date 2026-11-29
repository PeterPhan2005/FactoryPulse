import { z } from 'zod';
import { deviceKey, metricKey, scenarioTypes } from './telemetry.js';

export const loginInput = z.strictObject({
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  password: z.string().min(1).max(128),
});
export const expectedVersion = z.int().positive();
export const expected = z.strictObject({ expectedVersion });
export const severity = z.enum(['INFO','WARNING','CRITICAL']);
export const priorities = ['LOW','MEDIUM','HIGH','URGENT'] as const;

export const incidentInput = z.strictObject({
  deviceId: z.uuid(), title: z.string().trim().min(3).max(160),
  description: z.string().trim().max(10000).default(''), severity,
});

export const orderInput = z.strictObject({
  deviceId: z.uuid().optional(), incidentId: z.uuid().optional(), title: z.string().trim().min(3).max(160),
  description: z.string().trim().max(10000).default(''), priority: z.enum(priorities).default('MEDIUM'),
  assigneeUserId: z.uuid().optional(), dueAt: z.iso.datetime({offset:true}).optional(),
});

export const startInput = z.strictObject({
  type: z.enum(scenarioTypes), durationSec: z.int().min(10).max(300),
  params: z.strictObject({ target: z.number().optional() }).default({}),
});

export const sensorInput = z.strictObject({
  metricKey, displayName: z.string().trim().min(2).max(100), unit: z.enum(['°C','mm/s','kW','rpm','%','bar','A','V']),
  minValid: z.number(), maxValid: z.number(), precision: z.int().min(0).max(4), enabled: z.boolean().default(true),
});

export const equipmentType = z.enum(['MOTOR','PUMP','COMPRESSOR','CONVEYOR','CNC','FAN','OTHER']);
const metadata = z.string().trim().max(120).nullable().optional();
export const deviceInput = z.strictObject({
  name: z.string().trim().min(2).max(100), lineId: z.uuid(), deviceKey, equipmentType,
  manufacturer:metadata, model:metadata, serialNumber:metadata,
  expectedIntervalSec: z.int().min(1).max(300), offlineTimeoutSec: z.int().min(5).max(3600),
  simulationEnabled: z.boolean().default(false), sensors: z.array(sensorInput).min(1).max(16),
});
