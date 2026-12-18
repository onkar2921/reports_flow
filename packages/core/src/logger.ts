/**
 * Structured JSON logs. Every line is one JSON object with a `service` field, and job-related
 * lines carry `jobId` and `traceId`. That is what lets Kibana (or CloudWatch Logs Insights)
 * follow one report from the API, through the queue, to the worker and the insights step.
 */
import { pino, type Logger } from 'pino';

export function createLogger(service: string, level = process.env.LOG_LEVEL ?? 'info'): Logger {
  return pino({
    level,
    base: { service, env: process.env.APP_ENV ?? 'local' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    redact: { paths: ['password', 'passwordHash', 'req.headers.authorization', 'token'], censor: '[redacted]' },
  });
}

export type { Logger };
