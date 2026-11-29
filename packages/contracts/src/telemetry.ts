import { z } from 'zod';

export const operatingStates = ['RUNNING', 'STOPPED', 'MAINTENANCE'] as const;
export const scenarioTypes = ['NORMAL', 'OVERHEAT', 'VIBRATION_SPIKE', 'POWER_SPIKE', 'STOPPED', 'OFFLINE', 'DUPLICATE', 'OUT_OF_ORDER'] as const;
export const deviceKey = z.string().regex(/^[a-z0-9][a-z0-9-]{2,47}$/);
export const metricKey = z.string().regex(/^[a-z][a-z0-9_]{1,31}$/);
export const utcDateTime = z.iso.datetime();
export const telemetryPacket = z.strictObject({
  schemaVersion: z.literal(1),
  messageId: z.uuid(),
  deviceKey,
  bootId: z.uuid(),
  seq: z.int().nonnegative(),
  observedAt: utcDateTime,
  operatingState: z.enum(operatingStates),
  metrics: z.record(metricKey, z.number()).refine(metrics => {
    const count = Object.keys(metrics).length;
    return count >= 1 && count <= 16;
  }),
});
export type TelemetryPacket = z.infer<typeof telemetryPacket>;

export const telemetryTopic = (key: string) => `factorypulse/v1/devices/${key}/telemetry`;
export const telemetrySubscription = telemetryTopic('+');
