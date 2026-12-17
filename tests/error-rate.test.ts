import { beforeEach, describe, expect, it } from 'vitest';
import { diffFields } from '../src/audit/diff.js';
import {
  errorRateLastHour,
  recordResponse,
  resetErrorRate,
} from '../src/http/error-rate.js';

describe('error rate', () => {
  beforeEach(resetErrorRate);

  it('is 0 without requests', () => {
    expect(errorRateLastHour()).toBe(0);
  });

  it('counts only 5xx responses', () => {
    [200, 404, 401, 500].forEach((status) => recordResponse(status, 100));
    expect(errorRateLastHour(100)).toBe(0.25);
  });

  it('forgets responses older than an hour', () => {
    recordResponse(500, 100);
    recordResponse(200, 130);
    expect(errorRateLastHour(159)).toBe(0.5);
    expect(errorRateLastHour(160)).toBe(0);
  });
});

describe('diffFields', () => {
  it('lists only fields whose value changed', () => {
    const before = { status: 'operational', name: 'A', services: { x: true, y: false } };
    const after = { status: 'maintenance', name: 'A', services: { y: false, x: true } };
    expect(diffFields(before, after, ['status', 'name', 'services'])).toEqual({
      status: { from: 'operational', to: 'maintenance' },
    });
  });
});
