/**
 * Fixed-window rate limiter, per user. Protects the AI endpoint, which costs money per call.
 * In-memory is enough for a single API instance; with several instances this would move to Redis.
 */
import type { NextFunction, Response } from 'express';
import { tooManyRequests } from '@reportflow/core';
import type { AuthedRequest } from './auth.js';

export function rateLimit(limit: number, windowMs: number) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    const key = req.userId ?? req.ip ?? 'anonymous';
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    entry.count++;
    res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - entry.count)));
    if (entry.count > limit) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return next(tooManyRequests(`Too many AI requests. Try again in ${Math.ceil((entry.resetAt - now) / 1000)} seconds.`));
    }
    next();
  };
}
