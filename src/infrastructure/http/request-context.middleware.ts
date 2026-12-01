import type { NextFunction, Request, Response } from 'express';
import type { AppLogger, IdGenerator } from '../../application/ports/system';
import { LogContext } from '../observability/log-context';

const CORRELATION_HEADER = 'x-correlation-id';
const VALID_CORRELATION_ID = /^[\x21-\x7E]{1,128}$/;

/**
 * Opens the log context for the request (correlation id from the caller, or a
 * new one) and writes one access-log line per request. Health and metrics
 * scrapes are logged at debug level so they do not drown the business logs.
 */
export function requestContextMiddleware(ids: IdGenerator, logger: AppLogger, instanceId: string) {
  return (request: Request, response: Response, next: NextFunction): void => {
    const incoming = request.header(CORRELATION_HEADER);
    const correlationId = incoming !== undefined && VALID_CORRELATION_ID.test(incoming) ? incoming : ids.next();
    const requestId = ids.next();
    response.setHeader('X-Correlation-Id', correlationId);
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('X-Instance-Id', instanceId);
    const startedAt = performance.now();

    LogContext.run({ correlationId, requestId }, () => {
      response.on('finish', () => {
        const fields = {
          method: request.method,
          path: request.route?.path ?? request.path,
          status: response.statusCode,
          durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
        };
        const quiet = request.path.startsWith('/health') || request.path === '/metrics';
        if (quiet) {
          logger.debug('http request', fields);
        } else {
          logger.info('http request', fields);
        }
      });
      next();
    });
  };
}
