/**
 * @module http/error-rate
 * @layer infra
 * @description In-process share of API requests answered with a 5xx in the last hour.
 * Counts this process only and starts again after a restart.
 */

import type { FastifyInstance } from 'fastify';

const WINDOW_MINUTES = 60;

type Bucket = { minute: number; requests: number; errors: number };

let buckets: Bucket[] = [];

const currentMinute = () => Math.floor(Date.now() / 60_000);

export function recordResponse(statusCode: number, minute = currentMinute()): void {
  let bucket = buckets.at(-1);
  if (!bucket || bucket.minute !== minute) {
    bucket = { minute, requests: 0, errors: 0 };
    buckets = [...buckets.filter((b) => b.minute > minute - WINDOW_MINUTES), bucket];
  }
  bucket.requests += 1;
  if (statusCode >= 500) bucket.errors += 1;
}

/** Between 0 and 1. */
export function errorRateLastHour(minute = currentMinute()): number {
  const recent = buckets.filter((b) => b.minute > minute - WINDOW_MINUTES);
  const requests = recent.reduce((sum, b) => sum + b.requests, 0);
  const errors = recent.reduce((sum, b) => sum + b.errors, 0);
  return requests === 0 ? 0 : errors / requests;
}

export function registerErrorRate(app: FastifyInstance) {
  app.addHook('onResponse', async (req, reply) => {
    if (req.url.startsWith('/api/v1/')) recordResponse(reply.statusCode);
  });
}

/** Test helper */
export function resetErrorRate() {
  buckets = [];
}
