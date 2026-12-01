import { Body, Controller, ForbiddenException, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { RequestValidationError } from '../../application/errors';
import { TransactionQueries, WalletQueries } from '../../application/queries';
import { CreateWalletUseCase } from '../../application/wallet/create-wallet.use-case';
import { ReconcileWalletUseCase } from '../../application/wallet/reconcile-wallet.use-case';
import { SubmitWagerTransactionUseCase } from '../../application/wagering/submit-wager-transaction.use-case';
import {
  CreateWalletSchema,
  ExternalIdSchema,
  IdempotencyKeySchema,
  LedgerQuerySchema,
  ProviderIdSchema,
  WagerFieldsSchema,
  parseOrThrow,
  toSubmitCommand,
} from '../contracts/wager-contracts';
import { HealthService } from '../observability/health.service';
import { LogContext } from '../observability/log-context';
import type { PrometheusMetrics } from '../observability/prometheus-metrics';
import { PROMETHEUS } from '../nest/tokens';
import { Public, assertActsAsProvider, type AuthenticatedRequest } from './auth';
import {
  ledgerEntryView,
  reconciliationView,
  submissionStatusCode,
  submissionView,
  transactionView,
  walletView,
} from './presenters';

const uuid = new ParseUUIDPipe({
  exceptionFactory: () => new RequestValidationError('Path parameter must be a UUID'),
});

function correlationId(): string {
  return LogContext.current().correlationId ?? 'unknown';
}

@Controller('wallets')
export class WalletsController {
  constructor(
    private readonly createWallet: CreateWalletUseCase,
    private readonly reconcile: ReconcileWalletUseCase,
    private readonly wallets: WalletQueries,
  ) {}

  @Post()
  @HttpCode(201)
  async create(@Body() body: unknown) {
    const command = parseOrThrow(CreateWalletSchema, body, 'wallet');
    const wallet = await this.createWallet.execute(command, { correlationId: correlationId() });
    LogContext.assign({ walletId: wallet.id });
    return walletView(wallet);
  }

  @Get(':walletId')
  async get(@Param('walletId', uuid) walletId: string) {
    return walletView(await this.wallets.getWallet(walletId));
  }

  @Get(':walletId/ledger')
  async ledger(@Param('walletId', uuid) walletId: string, @Query() query: unknown) {
    const { cursor, limit } = parseOrThrow(LedgerQuerySchema, query, 'query');
    const page = await this.wallets.getLedgerPage(walletId, cursor, limit);
    return { walletId, items: page.entries.map(ledgerEntryView), nextCursor: page.nextCursor };
  }

  @Post(':walletId/reconciliation')
  @HttpCode(200)
  async reconciliation(@Param('walletId', uuid) walletId: string) {
    LogContext.assign({ walletId });
    return reconciliationView(await this.reconcile.execute(walletId));
  }
}

@Controller()
export class WageringController {
  constructor(
    private readonly submit: SubmitWagerTransactionUseCase,
    private readonly transactions: TransactionQueries,
  ) {}

  /**
   * Idempotent submission. The Idempotency-Key header is mandatory and is the
   * source of truth; the same key with the same payload returns the original
   * answer (status code included) with `idempotentReplay: true`.
   */
  @Post('wagering/transactions')
  async create(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    if (idempotencyKey === undefined) {
      throw new RequestValidationError('Idempotency-Key header is required', [
        { field: 'Idempotency-Key', message: 'required' },
      ]);
    }
    const key = parseOrThrow(IdempotencyKeySchema, idempotencyKey, 'Idempotency-Key header');
    const fields = parseOrThrow(WagerFieldsSchema, body, 'transaction');
    if (!assertActsAsProvider(request.identity, fields.providerId)) {
      throw new ForbiddenException('Authenticated provider does not match providerId');
    }
    LogContext.assign({ providerId: fields.providerId, walletId: fields.walletId });

    const result = await this.submit.execute(toSubmitCommand(fields, key), {
      source: 'http',
      correlationId: correlationId(),
    });
    if (result.type !== 'SETTLED') {
      throw new Error('HTTP submissions never go through the inbox');
    }
    const { transaction, idempotentReplay } = result;
    LogContext.assign({ transactionId: transaction.id });
    response.status(submissionStatusCode(transaction.status));
    response.setHeader('Idempotent-Replayed', String(idempotentReplay));
    response.setHeader('Location', `/wagering/transactions/${transaction.id}`);
    return submissionView(transaction, idempotentReplay);
  }

  @Get('wagering/transactions/:transactionId')
  async byId(@Param('transactionId', uuid) transactionId: string) {
    return transactionView(await this.transactions.getById(transactionId));
  }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  async byExternalId(@Param('providerId') providerId: string, @Param('externalTransactionId') externalTransactionId: string) {
    const provider = parseOrThrow(ProviderIdSchema, providerId, 'providerId');
    const external = parseOrThrow(ExternalIdSchema, externalTransactionId, 'externalTransactionId');
    return transactionView(await this.transactions.getByExternalId(provider, external));
  }
}

@Public()
@Controller()
export class OperationsController {
  constructor(
    private readonly health: HealthService,
    @Inject(PROMETHEUS) private readonly metrics: PrometheusMetrics,
  ) {}

  @Get('health/live')
  live() {
    return this.health.live();
  }

  @Get('health/ready')
  async ready(@Res({ passthrough: true }) response: Response) {
    const report = await this.health.ready();
    response.status(report.status === 'ready' ? 200 : 503);
    return report;
  }

  @Get('metrics')
  async scrape(@Res() response: Response) {
    response.setHeader('Content-Type', this.metrics.registry.contentType);
    response.send(await this.metrics.registry.metrics());
  }
}
