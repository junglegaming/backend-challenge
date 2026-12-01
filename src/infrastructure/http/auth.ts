import { type CanActivate, type ExecutionContext, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';

/*
 * Authentication extension point (see ARCHITECTURE.md, "Authentication").
 *
 * Authentication is out of scope for this delivery: the guard below is wired
 * globally but the default authenticator lets every request through. Plugging
 * an Identity Provider means implementing `ProviderAuthenticator` (e.g.
 * validating a Keycloak client-credentials JWT against its JWKS and mapping
 * the client id to a providerId) and binding it to PROVIDER_AUTHENTICATOR.
 * Controllers already compare the authenticated provider with the payload.
 */

export const PROVIDER_AUTHENTICATOR = Symbol('PROVIDER_AUTHENTICATOR');
const IS_PUBLIC = 'auth:public';

/** Marks routes that never require authentication (health checks, metrics). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

export type ProviderIdentity =
  | { readonly kind: 'anonymous' }
  | { readonly kind: 'provider'; readonly providerId: string }
  | { readonly kind: 'operator'; readonly subject: string };

export interface ProviderAuthenticator {
  /** Resolves the caller, or throws UnauthorizedException. */
  authenticate(request: Request): Promise<ProviderIdentity>;
}

/** Default: no IdP configured, every caller is anonymous. */
export class AllowAllAuthenticator implements ProviderAuthenticator {
  authenticate(): Promise<ProviderIdentity> {
    return Promise.resolve({ kind: 'anonymous' });
  }
}

export type AuthenticatedRequest = Request & { identity?: ProviderIdentity };

@Injectable()
export class ProviderAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(PROVIDER_AUTHENTICATOR) private readonly authenticator: ProviderAuthenticator,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [context.getHandler(), context.getClass()])) {
      return true;
    }
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    request.identity = await this.authenticator.authenticate(request);
    return true;
  }
}

/**
 * An authenticated provider may only act as itself. With the default
 * authenticator (anonymous) there is nothing to compare.
 */
export function assertActsAsProvider(identity: ProviderIdentity | undefined, providerId: string): boolean {
  return identity === undefined || identity.kind !== 'provider' || identity.providerId === providerId;
}
