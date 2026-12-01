import { createHash } from 'node:crypto';
import type { Money } from '../../domain/money/money';

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json | undefined };

/**
 * Canonical JSON: object keys sorted by UTF-16 code unit at every level, no
 * insignificant whitespace, `undefined` members omitted. For the values used
 * here (strings and nested objects only) this is the same output as RFC 8785
 * (JCS), so any client can reproduce the hash.
 */
export function canonicalJson(value: Json): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new TypeError('Canonical JSON does not support non-finite numbers');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item: Json) => canonicalJson(item)).join(',')}]`;
  }
  const object = value as { readonly [key: string]: Json | undefined };
  const members = Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key] as Json)}`);
  return `{${members.join(',')}}`;
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** Business fields of a wager submission; transport metadata is deliberately absent. */
export interface WagerPayloadFields {
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly playerId: string;
  readonly walletId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: string;
  readonly money: Money;
  readonly referenceExternalTransactionId?: string | undefined;
}

/**
 * payloadHash = hex(SHA-256(canonicalJson(fields))).
 *
 * Money is hashed in its normalized form ("25.5" and "25.50" are the same
 * payload). The Idempotency-Key, headers and envelope metadata (messageId,
 * occurredAt, correlation ids) are not part of the hash.
 */
export function wagerPayloadHash(fields: WagerPayloadFields): string {
  return sha256Hex(
    canonicalJson({
      providerId: fields.providerId,
      externalTransactionId: fields.externalTransactionId,
      playerId: fields.playerId,
      walletId: fields.walletId,
      roundId: fields.roundId,
      gameId: fields.gameId,
      kind: fields.kind,
      money: { amount: fields.money.amount, currency: fields.money.currency },
      referenceExternalTransactionId: fields.referenceExternalTransactionId,
    }),
  );
}
