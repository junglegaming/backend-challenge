import { describe, expect, it } from 'bun:test';
import { canonicalJson, sha256Hex, wagerPayloadHash, type WagerPayloadFields } from '../../../src/application/idempotency/payload-hash';
import { brl } from '../../support/builders';

const base: WagerPayloadFields = {
  providerId: 'provider-a',
  externalTransactionId: 'transaction-123',
  playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1',
  walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
  roundId: 'round-987',
  gameId: 'fortune-chimp',
  kind: 'BET',
  money: brl('25.00'),
};

describe('canonical JSON', () => {
  it('sorts keys at every level and drops insignificant whitespace', () => {
    expect(canonicalJson({ b: 1, a: { d: 'x', c: [2, 1] } })).toBe('{"a":{"c":[2,1],"d":"x"},"b":1}');
  });

  it('omits undefined members and keeps null', () => {
    expect(canonicalJson({ a: undefined, b: null })).toBe('{"b":null}');
  });

  it('escapes strings like JSON.stringify', () => {
    expect(canonicalJson({ text: 'quote " and é' })).toBe('{"text":"quote \\" and é"}');
  });

  it('refuses non-finite numbers', () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow(TypeError);
  });
});

describe('payload hash', () => {
  const hash = wagerPayloadHash(base);

  it('is the SHA-256 of the canonical business fields', () => {
    const expected = sha256Hex(
      '{"externalTransactionId":"transaction-123","gameId":"fortune-chimp","kind":"BET",' +
        '"money":{"amount":"25.00","currency":"BRL"},"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",' +
        '"providerId":"provider-a","roundId":"round-987","walletId":"0192f291-27dd-7d3f-8071-5f8685deef37"}',
    );
    expect(hash).toBe(expected);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not depend on the order the fields arrive in', () => {
    const reordered = Object.fromEntries(Object.entries(base).reverse()) as unknown as WagerPayloadFields;
    expect(wagerPayloadHash(reordered)).toBe(hash);
  });

  it('normalizes equivalent amounts', () => {
    expect(wagerPayloadHash({ ...base, money: brl('25') })).toBe(hash);
  });

  it.each([
    ['amount', { money: brl('25.01') }],
    ['kind', { kind: 'WIN' }],
    ['wallet', { walletId: '0192f291-27dd-7d3f-8071-000000000000' }],
    ['round', { roundId: 'round-988' }],
    ['reference', { referenceExternalTransactionId: 'bet-1' }],
  ])('changes when the %s changes (same key + different payload = conflict)', (_field, patch) => {
    expect(wagerPayloadHash({ ...base, ...patch })).not.toBe(hash);
  });
});
