import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { z } from 'zod';
import {
  JWT_AUDIENCE,
  JWT_ISSUER,
  JWT_SCOPE,
  type AppConfig,
} from '../config/app-config';
import { APP_CONFIG } from '../common/common.tokens';
import { AppError } from '../common/errors/app-error';
import { parseOrThrow } from '../common/validation/zod';

const issueTokenSchema = z
  .object({ apiKey: z.string().min(1).max(512) })
  .strict();

export interface TokenResponse {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
}

interface AccessTokenPayload {
  sub?: string;
  scope?: string;
  iss?: string;
  aud?: string | string[];
  exp?: number;
  jti?: string;
  [key: string]: unknown;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly jwtService: JwtService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  isAuthEnabled(): boolean {
    return this.config.authEnabled;
  }

  /**
   * Constant-time API key comparison using equal-length SHA-256 digests.
   */
  isValidApiKey(presented: string): boolean {
    const presentedDigest = createHash('sha256')
      .update(presented, 'utf8')
      .digest();
    const expectedDigest = createHash('sha256')
      .update(this.config.apiKey, 'utf8')
      .digest();
    return (
      presentedDigest.length === expectedDigest.length &&
      timingSafeEqual(presentedDigest, expectedDigest)
    );
  }

  async issueToken(rawBody: unknown): Promise<TokenResponse> {
    try {
      if (!this.config.authEnabled) {
        throw new AppError('AUTH_DISABLED', 'Authentication is disabled');
      }
      const { apiKey } = parseOrThrow(
        issueTokenSchema,
        rawBody,
        'Request body is invalid',
      );
      if (!this.isValidApiKey(apiKey)) {
        throw new AppError('AUTH_INVALID_API_KEY', 'API key is invalid');
      }
      const expiresIn = this.config.jwtTtlSeconds;
      const accessToken = await this.jwtService.signAsync(
        { sub: 'api-client', scope: JWT_SCOPE },
        {
          secret: this.config.jwtSecret,
          algorithm: 'HS256',
          expiresIn,
          issuer: JWT_ISSUER,
          audience: JWT_AUDIENCE,
          jwtid: randomUUID(),
        },
      );
      return { accessToken, tokenType: 'Bearer', expiresIn };
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError(
        'INTERNAL_ERROR',
        'Failed to issue access token',
        undefined,
        {
          cause: error,
        },
      );
    }
  }

  async assertValidAccessToken(token: string): Promise<void> {
    try {
      const payload = await this.jwtService.verifyAsync<AccessTokenPayload>(
        token,
        {
          secret: this.config.jwtSecret,
          algorithms: ['HS256'],
          issuer: JWT_ISSUER,
          audience: JWT_AUDIENCE,
        },
      );
      const scopes =
        typeof payload.scope === 'string' ? payload.scope.split(' ') : [];
      if (payload.sub !== 'api-client' || !scopes.includes(JWT_SCOPE)) {
        throw new AppError('AUTH_TOKEN_INVALID', 'Access token is invalid');
      }
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      if (error instanceof Error && error.name === 'TokenExpiredError') {
        throw new AppError('AUTH_TOKEN_EXPIRED', 'Access token has expired');
      }
      throw new AppError('AUTH_TOKEN_INVALID', 'Access token is invalid');
    }
  }
}
