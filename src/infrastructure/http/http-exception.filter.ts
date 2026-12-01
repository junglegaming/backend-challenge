import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import type { Response } from 'express';
import { ApplicationError, RequestValidationError, type ApplicationErrorKind } from '../../application/errors';
import type { AppLogger } from '../../application/ports/system';
import { describe } from '../../application/wagering/submit-wager-transaction.use-case';
import { DomainValidationError } from '../../domain/shared/domain-error';
import { LogContext } from '../observability/log-context';

const STATUS_BY_KIND: Readonly<Record<ApplicationErrorKind, number>> = {
  VALIDATION: HttpStatus.BAD_REQUEST,
  NOT_FOUND: HttpStatus.NOT_FOUND,
  CONFLICT: HttpStatus.CONFLICT,
  UNPROCESSABLE: HttpStatus.UNPROCESSABLE_ENTITY,
  TRANSIENT: HttpStatus.SERVICE_UNAVAILABLE,
  PERMANENT: HttpStatus.INTERNAL_SERVER_ERROR,
};

const HTTP_CODES: Readonly<Record<number, string>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'ROUTE_NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
};

/** Retry-After for transient failures: the provider resends the same Idempotency-Key. */
const RETRY_AFTER_SECONDS = 1;

export interface ErrorBody {
  error: {
    code: string;
    message: string;
    retryable: boolean;
    details?: Readonly<Record<string, unknown>>;
  };
  correlationId: string | null;
}

/**
 * One error format for every endpoint. Status codes are distinct per
 * situation, so a provider never has to parse messages to decide what to do:
 *
 *   400 malformed payload / missing header      fix the request
 *   404 resource in the URL not found
 *   409 idempotency conflict (key or external id reused with another payload)
 *   422 business rejection                      (transactions: body has status REJECTED)
 *   503 transient infrastructure failure        retry the same request later (Retry-After)
 *   500 permanent failure                       do not retry; escalate
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  constructor(private readonly logger: AppLogger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const { status, body } = this.map(exception);
    if (status === HttpStatus.SERVICE_UNAVAILABLE) {
      response.setHeader('Retry-After', String(RETRY_AFTER_SECONDS));
    }
    response.status(status).json(body);
  }

  private map(exception: unknown): { status: number; body: ErrorBody } {
    const correlationId = LogContext.current().correlationId ?? null;
    const build = (status: number, code: string, message: string, details?: Readonly<Record<string, unknown>>) => ({
      status,
      body: {
        error: {
          code,
          message,
          retryable: status === HttpStatus.SERVICE_UNAVAILABLE,
          ...(details === undefined || Object.keys(details).length === 0 ? {} : { details }),
        },
        correlationId,
      },
    });

    if (exception instanceof RequestValidationError) {
      return build(HttpStatus.BAD_REQUEST, exception.code, exception.message, { issues: exception.issues });
    }
    if (exception instanceof DomainValidationError) {
      return build(
        HttpStatus.BAD_REQUEST,
        exception.code,
        exception.message,
        exception.field === undefined ? undefined : { field: exception.field },
      );
    }
    if (exception instanceof ApplicationError) {
      const status = STATUS_BY_KIND[exception.kind];
      if (status >= 500) {
        this.logger.error('request failed', { code: exception.code, error: describe(exception) });
      }
      return build(status, exception.code, exception.message, exception.details);
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      return build(status, HTTP_CODES[status] ?? `HTTP_${status}`, exception.message);
    }
    this.logger.error('unhandled error', { error: describe(exception) });
    return build(HttpStatus.INTERNAL_SERVER_ERROR, 'INTERNAL_ERROR', 'Unexpected error');
  }
}
