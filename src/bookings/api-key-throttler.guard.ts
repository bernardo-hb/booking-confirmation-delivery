import { createHash } from 'node:crypto';
import { Inject, Injectable, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  ThrottlerGuard,
  getOptionsToken,
  getStorageToken,
  type ThrottlerModuleOptions,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import type { AppConfig } from '../config/app-config';
import { APP_CONFIG } from '../common/common.tokens';

/**
 * Rate limits POST /bookings per API key (hashed so the key never appears in
 * the throttler storage key). Disabled when RATE_LIMIT_ENABLED=false, which
 * tests use outside the dedicated rate-limit suite.
 */
@Injectable()
export class ApiKeyThrottlerGuard extends ThrottlerGuard {
  constructor(
    @Inject(getOptionsToken()) options: ThrottlerModuleOptions,
    @Inject(getStorageToken()) storageService: ThrottlerStorage,
    reflector: Reflector,
    @Inject(APP_CONFIG) private readonly appConfig: AppConfig,
  ) {
    super(options, storageService, reflector);
  }

  override async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.appConfig.rateLimitEnabled) {
      return true;
    }
    return super.canActivate(context);
  }

  protected override getTracker(req: Record<string, any>): Promise<string> {
    const headers: unknown = req.headers;
    const header: unknown =
      headers !== null && typeof headers === 'object'
        ? (headers as Record<string, unknown>)['x-api-key']
        : undefined;
    if (typeof header === 'string' && header.length > 0) {
      return Promise.resolve(
        `apikey:${createHash('sha256').update(header, 'utf8').digest('hex')}`,
      );
    }
    const ip: unknown = req.ip;
    return Promise.resolve(`ip:${typeof ip === 'string' ? ip : 'unknown'}`);
  }
}
