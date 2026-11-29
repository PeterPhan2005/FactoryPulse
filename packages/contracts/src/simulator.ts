import { z } from 'zod';
import { operatingStates, scenarioTypes } from './telemetry.js';

export const heartbeatInput = z.strictObject({
  instanceId: z.uuid(),
  brokerConnected: z.boolean(),
  devices: z.array(z.strictObject({
    deviceId: z.uuid(), bootId: z.uuid(), lastSeq: z.int().nonnegative(),
    activeScenarioId: z.uuid().optional(), operatingState: z.enum(operatingStates),
  })).max(500).refine(devices => new Set(devices.map(device => device.deviceId)).size === devices.length),
});
export const claimInput = z.strictObject({ instanceId: z.uuid(), expectedVersion: z.int().positive() });
export const finishInput = claimInput.extend({
  outcome: z.enum(['COMPLETED', 'FAILED']), reason: z.string().trim().max(120).optional(),
});

export type ScenarioConfig = {
  id: string;
  type: typeof scenarioTypes[number];
  version: number;
  durationSec: number;
  params: { target?: number };
  startsAt?: string;
  leaseUntil?: string;
  claimedByInstanceId?: string;
};

export type SimulatorConfig = {
  pollIntervalMs: number;
  deviceLimit: number;
  devices: Array<{
    id: string;
    deviceKey: string;
    factoryId: string;
    expectedIntervalSec: number;
    sensors: Array<{ metricKey: string; minValid: number; maxValid: number; unit: string; triggerThreshold?: number }>;
    queuedScenario?: ScenarioConfig;
    runningScenario?: ScenarioConfig;
  }>;
};

export type SimulatorHeartbeat = z.infer<typeof heartbeatInput>;
