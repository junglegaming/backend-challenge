/**
 * Base class for every error raised by the domain layer.
 *
 * `code` is a stable, machine-readable identifier. Adapters (HTTP, SQS) map
 * error classes to transport semantics; the domain never knows about them.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;

  protected constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The input violates a domain contract (malformed money, missing reference...). */
export class DomainValidationError extends DomainError {
  constructor(
    readonly code: string,
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }
}

/** Raised when a value object or entity would be created in an impossible state. */
export class InvariantViolationError extends DomainError {
  readonly code = 'INVARIANT_VIOLATION';

  constructor(message: string) {
    super(message);
  }
}
