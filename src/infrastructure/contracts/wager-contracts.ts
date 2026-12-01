import { z } from 'zod';
import { RequestValidationError } from '../../application/errors';
import type { SubmitWagerTransactionCommand } from '../../application/wagering/submit-wager-transaction.use-case';
import { SUBMITTABLE_KINDS } from '../../domain/wagering/wager-transaction';

/*
 * Transport contracts shared by the HTTP API and the SQS consumer, so both
 * entry points accept exactly the same commands. Shape only: money amounts and
 * business rules are validated by the domain.
 */

/** Visible ASCII, no spaces: safe in logs, headers and SQL without escaping concerns. */
const token = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[\x21-\x7E]+$/, 'must be visible ASCII without spaces');

/** Provider ids never start with "_", which is reserved for internal transactions. */
export const ProviderIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'must be 1-64 chars of [A-Za-z0-9._-], not starting with a symbol');
export const ExternalIdSchema = token(128);
export const IdempotencyKeySchema = token(255);

export const MoneySchema = z.object({
  amount: z.string({ error: 'amount must be a decimal string' }),
  currency: z.string(),
});

export const WagerFieldsSchema = z.object({
  providerId: ProviderIdSchema,
  externalTransactionId: ExternalIdSchema,
  playerId: z.uuid(),
  walletId: z.uuid(),
  roundId: token(128),
  gameId: token(128),
  kind: z.enum(SUBMITTABLE_KINDS),
  money: MoneySchema,
  referenceExternalTransactionId: ExternalIdSchema.optional(),
});

export const WagerRequestedEnvelopeSchema = z.object({
  messageId: token(256),
  type: z.literal('WagerTransactionRequested'),
  occurredAt: z.iso.datetime({ offset: true }),
  correlationId: token(128).optional(),
  data: WagerFieldsSchema.extend({ idempotencyKey: IdempotencyKeySchema }),
});

export type WagerRequestedEnvelope = z.infer<typeof WagerRequestedEnvelopeSchema>;

export const CreateWalletSchema = z.object({
  playerId: z.uuid(),
  initialBalance: MoneySchema,
});

export const LedgerQuerySchema = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown, what: string): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new RequestValidationError(
      `Invalid ${what}`,
      result.error.issues.map((issue) => ({ field: issue.path.join('.') || '(root)', message: issue.message })),
    );
  }
  return result.data;
}

export function toSubmitCommand(
  fields: z.infer<typeof WagerFieldsSchema>,
  idempotencyKey: string,
): SubmitWagerTransactionCommand {
  return {
    providerId: fields.providerId,
    externalTransactionId: fields.externalTransactionId,
    idempotencyKey,
    playerId: fields.playerId,
    walletId: fields.walletId,
    roundId: fields.roundId,
    gameId: fields.gameId,
    kind: fields.kind,
    money: { amount: fields.money.amount, currency: fields.money.currency },
    referenceExternalTransactionId: fields.referenceExternalTransactionId,
  };
}
