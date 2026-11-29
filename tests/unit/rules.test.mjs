import { describe, expect, it } from '@jest/globals';
import { evaluateThreshold } from '../../dist/packages/domain/src/rules.js';
import { telemetryPacket } from '../../dist/packages/contracts/src/telemetry.js';

const date = new Date('2026-01-01T00:00:00.000Z');
const gt = { comparator: 'GT', threshold: 80, clearThreshold: 75, triggerCount: 2, clearCount: 2 };
const initial = { breach: 0, clear: 0, firstBreachAt: null };
const packet = {
  schemaVersion: 1, messageId: '6b7ea631-1c8c-449e-a69b-9e80e48c5d13', deviceKey: 'motor-a01',
  bootId: '937b5451-07dc-4a73-9118-cb00b07432df', seq: 0, observedAt: date.toISOString(), operatingState: 'RUNNING',
  metrics: { temperature_c: 85 },
};

describe('ordered rule evaluation', () => {
  it('uses a strict threshold and records the first consecutive breach', () => {
    expect(evaluateThreshold(gt, initial, 80, date, false).breach).toBe(0);
    const first = evaluateThreshold(gt, initial, 85, date, false);
    const later = new Date(date.getTime() + 2000);
    expect(first.trigger).toBe(false);
    expect(evaluateThreshold(gt, first, 85, later, false)).toMatchObject({ firstBreachAt: date, trigger: true });
    expect(evaluateThreshold(gt, first, undefined, later, false)).toMatchObject(initial);
    expect(evaluateThreshold(gt, first, 85, later, false, true)).toMatchObject({ breach: 1, firstBreachAt: later, trigger: false });
  });

  it('preserves an alert across hysteresis and requires consecutive recovery', () => {
    const first = evaluateThreshold(gt, initial, 75, date, true);
    expect(first.recover).toBe(false);
    expect(evaluateThreshold(gt, first, 76, date, true).clear).toBe(0);
    expect(evaluateThreshold(gt, first, 75, date, true).recover).toBe(true);
    expect(evaluateThreshold(gt, first, 75, date, true, true).recover).toBe(false);
  });

  it('supports low thresholds with inclusive recovery', () => {
    const lt = { ...gt, comparator: 'LT', threshold: 5, clearThreshold: 7, triggerCount: 1, clearCount: 1 };
    expect(evaluateThreshold(lt, initial, 4.9, date, false).trigger).toBe(true);
    expect(evaluateThreshold(lt, initial, 5, date, false).trigger).toBe(false);
    expect(evaluateThreshold(lt, initial, 7, date, true).recover).toBe(true);
  });
});

describe('wire schema', () => {
  it('accepts the versioned contract', () => expect(telemetryPacket.safeParse(packet).success).toBe(true));
  it.each([
    { extra: true }, { deviceKey: 'motor/other' }, { messageId: 'not-a-uuid' }, { seq: -1 }, { seq: 2 ** 53 },
    { observedAt: '2026-01-01T01:00:00+01:00' }, { operatingState: 'UNKNOWN' }, { metrics: {} },
    { metrics: { temperature_c: '85' } }, { metrics: { temperature_c: Number.POSITIVE_INFINITY } },
  ])('rejects invalid properties: %p', (patch) => expect(telemetryPacket.safeParse({ ...packet, ...patch }).success).toBe(false));
});
